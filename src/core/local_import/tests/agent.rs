use super::common::*;
use crate::core::agents::scan::AgentEntryKind;
use crate::core::agents::{paths as agent_paths, service as agent_service};
use crate::core::content_identity::content_hash;
use crate::core::deploy::common::BACKUP_PREFIX;
use crate::core::deploy::{baseline, service as deploy_service};
use crate::core::library::install::{TakeoverOrigin, commit_takeover};
use crate::core::local_import::common::{LocalOrigin, read_metadata};
use crate::core::local_import::staging::stage_skill;
use crate::core::model::{DeployMode, InstalledSkill, OperationProgress};
use crate::core::operations::test_context;
use crate::core::test_support::TempDir;

const AGENT: &str = "codex";

struct AgentEnv {
    temp: TempDir,
    repo: CentralRepo,
    store: Arc<Store>,
    home: std::path::PathBuf,
    root: std::path::PathBuf,
    session: LocalImports,
}

fn agent_env() -> AgentEnv {
    let temp = TempDir::new();
    let repo = CentralRepo::new(temp.path().join("central"));
    repo.ensure().unwrap();
    let store = Arc::new(Store::open(&repo).unwrap());
    let mut settings = store.settings().unwrap();
    settings.deploy_mode = DeployMode::Link;
    store.save_settings(&settings).unwrap();
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let root = home.join(".codex").join("skills");
    fs::create_dir_all(&root).unwrap();
    AgentEnv {
        temp,
        repo,
        store,
        home,
        root,
        session: LocalImports::default(),
    }
}

fn set_deploy_mode(env: &AgentEnv, mode: DeployMode) {
    let mut settings = env.store.settings().unwrap();
    settings.deploy_mode = mode;
    env.store.save_settings(&settings).unwrap();
}

fn scan(env: &AgentEnv) -> LocalDiscovery {
    env.session.scan_agents(&env.store, &env.home).unwrap()
}

fn import_folder(env: &AgentEnv, root: &std::path::Path) -> InstalledSkill {
    let discovery = add(&env.session, &env.repo, &[root]);
    let report = import(&env.session, &env.repo, &env.store, &ids(&discovery));
    assert_eq!(report.items[0].status, ImportStatus::Added);
    report.items[0].skill.clone().unwrap()
}

fn origin_for(env: &AgentEnv, dir_name: &str) -> TakeoverOrigin {
    let root = agent_paths::normalize(&env.root);
    TakeoverOrigin {
        agent_key: AGENT.to_owned(),
        home: env.home.clone(),
        agent_root: root.clone(),
        source_root: root.join(dir_name),
        source_dir_name: dir_name.to_owned(),
    }
}

fn installing_progress() -> OperationProgress {
    OperationProgress {
        phase: "installing".to_owned(),
        current: None,
        total: None,
        bytes: None,
        bytes_total: None,
        detail: None,
        cancellable: false,
    }
}

fn deployment_entries(env: &AgentEnv) -> Vec<String> {
    fs::read_dir(&env.root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

fn reject_deployment_insert(env: &AgentEnv, dir_name: &str) -> rusqlite::Connection {
    let db = rusqlite::Connection::open(env.repo.database_path()).unwrap();
    db.execute_batch(&format!(
        "CREATE TRIGGER reject_takeover BEFORE INSERT ON deployments
         WHEN NEW.dir_name = '{dir_name}'
         BEGIN SELECT RAISE(ABORT, 'forced deployment failure'); END;"
    ))
    .unwrap();
    db
}

#[test]
fn agent_scan_only_returns_unmanaged_physical_skill_folders_and_ignores_links() {
    let env = agent_env();
    set_deploy_mode(&env, DeployMode::Copy);
    write_skill(&env.root.join("physical"), "physical", "one");
    fs::create_dir_all(env.root.join("ordinary")).unwrap();
    let invalid = env.root.join("invalid");
    fs::create_dir_all(&invalid).unwrap();
    fs::write(invalid.join("SKILL.md"), "invalid yaml").unwrap();
    fs::write(env.root.join("notes.txt"), "notes").unwrap();

    let library_source = env.temp.path().join("library-source");
    write_skill(&library_source, "managed", "library");
    let managed = import_folder(&env, &library_source);
    deploy_service::set(
        &env.store,
        &env.repo,
        &env.home,
        deploy_service::DeploymentRequest {
            agent_key: AGENT,
            skill_id: &managed.id,
            enabled: true,
            mode: None,
        },
        &test_context(false),
    )
    .unwrap();
    assert!(
        fs::symlink_metadata(env.root.join("managed"))
            .unwrap()
            .is_dir()
    );

    let outside = env.temp.path().join("outside");
    write_skill(&outside, "external", "outside");
    directory_link(&outside, &env.root.join("external"));
    let dangling_target = env.temp.path().join("dangling-target");
    fs::create_dir_all(&dangling_target).unwrap();
    directory_link(&dangling_target, &env.root.join("dangling"));
    fs::remove_dir_all(&dangling_target).unwrap();
    directory_link(
        &env.repo.skill_path(&managed.root_relpath).unwrap(),
        &env.root.join("library-link"),
    );
    env.session.discard();

    let discovery = scan(&env);
    assert_eq!(
        discovery
            .candidates
            .iter()
            .map(|candidate| candidate.name.as_str())
            .collect::<Vec<_>>(),
        ["physical"]
    );
    assert_eq!(discovery.sources.len(), 1);
    assert_eq!(discovery.sources[0].kind, LocalSourceKind::Agent);
    assert_eq!(discovery.sources[0].status, "ready");
    assert_eq!(discovery.sources[0].path, agent_paths::display(&env.root));

    let snapshot =
        agent_service::directory_snapshot(&env.store, &env.repo, &env.home, AGENT).unwrap();
    let entry = |name: &str| {
        snapshot
            .entries
            .iter()
            .find(|entry| entry.name == name)
            .unwrap()
    };
    assert_eq!(entry("physical").kind, AgentEntryKind::Skill);
    assert!(!entry("physical").managed);
    assert_eq!(entry("managed").kind, AgentEntryKind::Skill);
    assert!(entry("managed").managed);
    assert_eq!(entry("dangling").kind, AgentEntryKind::DanglingLink);
    assert!(!entry("external").managed);
    assert!(!entry("library-link").managed);
    if fs::canonicalize(env.root.join("external")).is_ok() {
        assert_eq!(entry("external").kind, AgentEntryKind::ExternalLink);
        assert_eq!(entry("library-link").kind, AgentEntryKind::LibraryLink);
    } else {
        // A virtualized volume can hide junction targets from the process.
        assert_eq!(entry("external").kind, AgentEntryKind::DanglingLink);
        assert_eq!(entry("library-link").kind, AgentEntryKind::DanglingLink);
    }
    assert!(
        snapshot
            .entries
            .iter()
            .all(|entry| entry.name != "ordinary")
    );
    assert!(snapshot.entries.iter().all(|entry| entry.name != "invalid"));
    assert!(
        discovery
            .candidates
            .iter()
            .all(|candidate| matches!(candidate.origin, LocalOrigin::Agent { .. }))
    );
}

#[test]
fn scan_agents_collects_all_agents_with_skills_and_skips_empty_directories() {
    let env = agent_env();
    write_skill(&env.root.join("codex-skill"), "codex-skill", "one");
    let claude_root = env.home.join(".claude").join("skills");
    write_skill(&claude_root.join("claude-skill"), "claude-skill", "two");
    fs::create_dir_all(env.home.join(".cursor").join("skills")).unwrap();

    let discovery = env.session.scan_agents(&env.store, &env.home).unwrap();
    assert_eq!(
        discovery
            .candidates
            .iter()
            .map(|candidate| candidate.name.as_str())
            .collect::<Vec<_>>(),
        ["claude-skill", "codex-skill"]
    );
    assert_eq!(discovery.sources.len(), 2);
    assert!(
        discovery
            .sources
            .iter()
            .all(|source| source.kind == LocalSourceKind::Agent)
    );
    let labels = discovery
        .candidates
        .iter()
        .map(|candidate| match &candidate.origin {
            LocalOrigin::Agent { label, .. } => label.clone(),
            _ => panic!("expected agent origin"),
        })
        .collect::<Vec<_>>();
    assert!(labels.iter().any(|label| label == "Codex"));
    assert!(labels.iter().any(|label| label == "Claude Code"));
}

#[test]
fn agent_takeover_copies_to_library_and_records_a_copy_deployment_without_touching_the_source() {
    let env = agent_env();
    let other = env.temp.path().join("other-source");
    write_skill(&other, "demo", "library body");
    let existing = import_folder(&env, &other);
    assert_eq!(existing.root_relpath, "demo");

    let source_dir = env.root.join("source-dir");
    write_skill(&source_dir, "demo", "agent body");
    let discovery = scan(&env);
    let report = import(&env.session, &env.repo, &env.store, &ids(&discovery));
    assert_eq!(report.items[0].status, ImportStatus::Added);
    let skill = report.items[0].skill.clone().unwrap();
    assert_eq!(skill.root_relpath, "demo-2");
    assert!(skill.source.is_none());

    let library_path = env.repo.skill_path("demo-2").unwrap();
    assert!(
        fs::read_to_string(library_path.join("SKILL.md"))
            .unwrap()
            .ends_with("agent body")
    );
    let metadata = fs::symlink_metadata(&source_dir).unwrap();
    assert!(metadata.is_dir());
    assert!(!crate::core::agents::common::is_link(&metadata));
    assert!(
        fs::read_to_string(source_dir.join("SKILL.md"))
            .unwrap()
            .ends_with("agent body")
    );
    let expected = baseline::compute(&source_dir).unwrap();
    assert_eq!(baseline::compute(&library_path).unwrap(), expected);
    assert_eq!(
        content_hash(&source_dir).unwrap(),
        content_hash(&library_path).unwrap()
    );

    let records = env.store.deployment_records_for_skill(&skill.id).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].dir_name, "source-dir");
    assert_eq!(records[0].mode, DeployMode::Copy);
    assert_eq!(records[0].deployed_hash.as_deref(), Some(expected.as_str()));
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
    assert!(
        deployment_entries(&env)
            .iter()
            .all(|name| !name.starts_with(BACKUP_PREFIX))
    );
    assert!(env.session.snapshot().candidates.is_empty());

    let rescanned = scan(&env);
    assert!(rescanned.candidates.is_empty());
}

#[test]
fn source_changes_after_staging_are_rejected_without_touching_library_or_directory() {
    let env = agent_env();
    let source_dir = env.root.join("source-dir");
    write_skill(&source_dir, "demo", "before");
    let metadata = read_metadata(&source_dir).unwrap();
    let context = test_context(false);
    let downloaded =
        stage_skill(&env.repo.staging_dir(), &source_dir, &metadata, &context).unwrap();
    write_skill(&source_dir, "demo", "changed");
    let error = commit_takeover(
        &env.repo,
        &env.store,
        &downloaded,
        &origin_for(&env, "source-dir"),
        &context,
        installing_progress(),
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(
        error.details.as_ref().unwrap()["rescanRequired"].as_bool(),
        Some(true)
    );
    assert!(
        fs::read_to_string(source_dir.join("SKILL.md"))
            .unwrap()
            .ends_with("changed")
    );
    assert!(env.store.list_skills().unwrap().is_empty());
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
    assert!(
        deployment_entries(&env)
            .iter()
            .all(|name| !name.starts_with(BACKUP_PREFIX))
    );
}

#[test]
fn database_failure_rolls_back_the_library_copy_and_retry_reuses_the_existing_skill() {
    let env = agent_env();
    let existing_source = env.temp.path().join("existing-source");
    write_skill(&existing_source, "demo", "shared body");
    let existing = import_folder(&env, &existing_source);

    let source_dir = env.root.join("source-dir");
    write_skill(&source_dir, "demo", "shared body");
    let db = reject_deployment_insert(&env, "source-dir");
    let discovery = scan(&env);
    let report = import(&env.session, &env.repo, &env.store, &ids(&discovery));
    assert_eq!(report.items[0].status, ImportStatus::Failed);
    assert_eq!(
        report.items[0].error.as_ref().unwrap().code,
        ErrorCode::Database
    );
    assert!(fs::symlink_metadata(&source_dir).unwrap().is_dir());
    assert!(
        fs::read_to_string(source_dir.join("SKILL.md"))
            .unwrap()
            .ends_with("shared body")
    );
    assert_eq!(env.store.list_skills().unwrap().len(), 1);
    assert_eq!(env.store.skill(&existing.id).unwrap().unwrap(), existing);
    assert!(
        env.store
            .deployments_for_root(&env.root)
            .unwrap()
            .is_empty()
    );

    db.execute_batch("DROP TRIGGER reject_takeover").unwrap();
    let retry = import(
        &env.session,
        &env.repo,
        &env.store,
        &ids(&env.session.snapshot()),
    );
    assert_eq!(retry.items[0].status, ImportStatus::Existing);
    assert_eq!(retry.items[0].skill.as_ref().unwrap().id, existing.id);
    assert_eq!(env.store.list_skills().unwrap().len(), 1);
    assert!(fs::symlink_metadata(&source_dir).unwrap().is_dir());
    let records = env
        .store
        .deployment_records_for_skill(&existing.id)
        .unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].dir_name, "source-dir");
    assert_eq!(records[0].mode, DeployMode::Copy);
}
