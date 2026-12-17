use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;

use super::authorize::EntryState;
use super::baseline;
use super::common::CandidateState;
use super::service;
use crate::core::agents::common::is_link;
use crate::core::agents::paths;
use crate::core::central_repo::CentralRepo;
use crate::core::content_identity::content_hash;
use crate::core::error::ErrorCode;
use crate::core::model::{
    DeployMode, InstalledSkill, LocalState, PendingDeployment, PendingOperation, UpdateState,
};
use crate::core::operations::{self, OperationQueue};
use crate::core::store::Store;
use crate::core::test_support::TempDir;

struct Env {
    repo: CentralRepo,
    store: Arc<Store>,
    home: PathBuf,
    agent: String,
    root: PathBuf,
    // Dropped last: the SQLite handle must be closed before the directory is
    // removed, otherwise Windows refuses to delete the database file.
    _temp: TempDir,
}

fn env(mode: DeployMode) -> Env {
    let temp = TempDir::in_dir(&project_temp(), "deploy-test-");
    let repo = CentralRepo::new(temp.path().join("data"));
    repo.ensure().unwrap();
    let store = Arc::new(Store::open(&repo).unwrap());
    let mut settings = store.settings().unwrap();
    settings.deploy_mode = mode;
    store.save_settings(&settings).unwrap();

    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let root = temp.path().join("agent-skills");
    let agent = "test_agent".to_owned();
    store
        .execute_batch_for_test(&format!(
            "INSERT INTO agents (key, display_name, global_skills_path, project_skills_path, updated_at)
             VALUES ('{agent}', 'Test Agent', '{}', NULL, 1)",
            paths::display(&root).replace('\'', "''")
        ))
        .unwrap();

    Env {
        repo,
        store,
        home,
        agent,
        root,
        _temp: temp,
    }
}

fn project_temp() -> PathBuf {
    let path = std::env::current_dir().unwrap().join("temp");
    fs::create_dir_all(&path).unwrap();
    path
}

fn add_skill(env: &Env, id: &str, name: &str) -> InstalledSkill {
    let root = env.repo.skill_path(name).unwrap();
    fs::create_dir_all(&root).unwrap();
    fs::write(
        root.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: Demo\n---\nbody\n"),
    )
    .unwrap();
    let hash = content_hash(&root).unwrap();
    let skill = InstalledSkill {
        id: id.to_owned(),
        display_name: name.to_owned(),
        root_relpath: name.to_owned(),
        root_key: crate::core::naming::root_key(name),
        source: None,
        installed_revision: None,
        remote_revision: None,
        baseline_hash: Some(hash.clone()),
        current_hash: Some(hash),
        local_state: LocalState::Clean,
        update_state: UpdateState::Unknown,
        update_checked_at: None,
        created_at: 1,
        updated_at: 1,
        last_error: None,
    };
    env.store.insert_skill(&skill).unwrap();
    skill
}

fn deploy(
    env: &Env,
    skill_id: &str,
    enabled: bool,
) -> crate::core::error::Result<super::common::DeploymentOutcome> {
    deploy_with_mode(env, skill_id, enabled, None)
}

fn deploy_with_mode(
    env: &Env,
    skill_id: &str,
    enabled: bool,
    mode: Option<DeployMode>,
) -> crate::core::error::Result<super::common::DeploymentOutcome> {
    let context = operations::test_context(false);
    service::set(
        &env.store,
        &env.repo,
        &env.home,
        service::DeploymentRequest {
            agent_key: &env.agent,
            skill_id,
            enabled,
            mode,
        },
        &context,
    )
}

fn deployment_record(env: &Env, skill_id: &str) -> Option<crate::core::model::DeploymentRecord> {
    let target = env
        .store
        .deploy_targets()
        .unwrap()
        .into_iter()
        .find(|target| paths::same_path(Path::new(&target.root_path), &env.root))?;
    env.store.deployment_record(&target.id, skill_id).unwrap()
}

fn change_path(env: &Env, new_root: &Path) {
    let patch = crate::core::agents::config::AgentPatch {
        global_skills_path: Some(paths::display(new_root)),
        ..Default::default()
    };
    crate::core::agents::config::update(&env.store, &env.repo, &env.home, &env.agent, patch)
        .unwrap();
}

#[test]
fn baseline_covers_every_entry_including_empty_directories() {
    let temp = TempDir::new();
    let root = temp.path().join("skill");
    fs::create_dir_all(root.join("empty")).unwrap();
    fs::create_dir_all(root.join(".hidden")).unwrap();
    fs::write(root.join(".hidden/note.txt"), b"kept").unwrap();
    fs::write(root.join("SKILL.md"), b"---\nname: demo\n---\n").unwrap();

    let first = baseline::compute(&root).unwrap();

    fs::create_dir_all(root.join("another-empty")).unwrap();
    let second = baseline::compute(&root).unwrap();
    assert_ne!(first, second);
    assert!(baseline::matches(&root, &second).unwrap());
    assert!(!baseline::matches(&root, &first).unwrap());
}

#[test]
fn baseline_compares_raw_bytes_so_newlines_and_binary_count() {
    let temp = TempDir::new();
    let root = temp.path().join("skill");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("note.txt"), b"first\r\nsecond\r\n").unwrap();
    let crlf = baseline::compute(&root).unwrap();

    fs::write(root.join("note.txt"), b"first\nsecond\n").unwrap();
    let lf = baseline::compute(&root).unwrap();
    assert_ne!(crlf, lf);

    fs::write(root.join("blob.bin"), [0u8, 159, 146, 150]).unwrap();
    let first = baseline::compute(&root).unwrap();
    fs::write(root.join("blob.bin"), [0u8, 159, 146, 151]).unwrap();
    assert_ne!(first, baseline::compute(&root).unwrap());
}

#[test]
fn baseline_refuses_a_tree_that_gained_a_link() {
    let temp = TempDir::new();
    let root = temp.path().join("skill");
    let target = temp.path().join("target");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&target).unwrap();
    fs::write(root.join("SKILL.md"), b"body").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, root.join("alias")).unwrap();
    #[cfg(windows)]
    junction::create(&target, root.join("alias")).unwrap();

    assert!(baseline::compute(&root).is_err());
}

#[test]
fn adding_a_link_deploys_and_retracting_removes_only_the_link() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");

    let outcome = deploy(&env, "one", true).unwrap();
    assert!(outcome.changed);
    assert_eq!(outcome.mode, Some(DeployMode::Link));

    let deployed = env.root.join("demo");
    assert!(is_link(&fs::symlink_metadata(&deployed).unwrap()));
    let record = deployment_record(&env, "one").unwrap();
    assert_eq!(record.mode, DeployMode::Link);
    assert_eq!(record.deployed_hash, None);
    assert_eq!(
        env.store.target_skill_ids(&record.target_id).unwrap(),
        ["one"]
    );

    // A virtualized volume can hide the junction target from the process; the
    // delegation itself is still a real reparse point. Retraction is checked
    // where the target resolves.
    if super::authorize::classify(&deployed, Some(&env.repo.skill_path("demo").unwrap()))
        != EntryState::LinkToSkill
    {
        return;
    }

    let outcome = deploy(&env, "one", false).unwrap();
    assert!(outcome.changed);
    assert!(fs::symlink_metadata(&deployed).is_err());
    assert!(
        env.repo
            .skill_path("demo")
            .unwrap()
            .join("SKILL.md")
            .is_file()
    );
    assert!(deployment_record(&env, "one").is_none());
    assert!(env.root.is_dir());
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
}

#[test]
fn adding_a_copy_saves_the_baseline_and_refuses_to_remove_a_changed_copy() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");

    let outcome = deploy(&env, "one", true).unwrap();
    assert_eq!(outcome.mode, Some(DeployMode::Copy));
    let deployed = env.root.join("demo");
    let source = env.repo.skill_path("demo").unwrap();
    assert_eq!(
        fs::read(deployed.join("SKILL.md")).unwrap(),
        fs::read(source.join("SKILL.md")).unwrap()
    );
    let record = deployment_record(&env, "one").unwrap();
    let hash = record.deployed_hash.clone().unwrap();
    assert_eq!(baseline::compute(&deployed).unwrap(), hash);

    fs::write(
        deployed.join("SKILL.md"),
        b"---\nname: demo\n---\nchanged\n",
    )
    .unwrap();
    let error = deploy(&env, "one", false).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(error.details.as_ref().unwrap()["reason"], "copy_modified");
    assert!(deployed.join("SKILL.md").is_file());
    assert!(deployment_record(&env, "one").is_some());

    fs::write(
        deployed.join("SKILL.md"),
        fs::read(source.join("SKILL.md")).unwrap(),
    )
    .unwrap();
    let outcome = deploy(&env, "one", false).unwrap();
    assert!(outcome.changed);
    assert!(fs::symlink_metadata(&deployed).is_err());
    assert!(deployment_record(&env, "one").is_none());
}

#[test]
fn a_skill_can_override_the_default_deployment_mode() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");

    let outcome = deploy_with_mode(&env, "one", true, Some(DeployMode::Copy)).unwrap();
    assert!(outcome.changed);
    assert_eq!(outcome.mode, Some(DeployMode::Copy));
    assert_eq!(
        deployment_record(&env, "one").unwrap().mode,
        DeployMode::Copy
    );
    assert!(!is_link(
        &fs::symlink_metadata(env.root.join("demo")).unwrap()
    ));
    let drawer = service::drawer(&env.store, &env.repo, &env.home, &env.agent).unwrap();
    assert_eq!(drawer.candidates[0].mode, Some(DeployMode::Copy));
}

#[test]
fn switching_a_deployed_skills_mode_replaces_its_deployment() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();

    let outcome = deploy_with_mode(&env, "one", true, Some(DeployMode::Link)).unwrap();
    assert!(outcome.changed);
    assert_eq!(outcome.mode, Some(DeployMode::Link));
    assert_eq!(
        deployment_record(&env, "one").unwrap().mode,
        DeployMode::Link
    );
    assert!(is_link(
        &fs::symlink_metadata(env.root.join("demo")).unwrap()
    ));

    // A virtualized volume can hide the junction target from the process; the
    // delegation itself is still a real reparse point.
    let source = env.repo.skill_path("demo").unwrap();
    if super::authorize::classify(&env.root.join("demo"), Some(&source)) != EntryState::LinkToSkill
    {
        return;
    }

    let outcome = deploy_with_mode(&env, "one", true, Some(DeployMode::Copy)).unwrap();
    assert!(outcome.changed);
    assert_eq!(outcome.mode, Some(DeployMode::Copy));
    assert_eq!(
        deployment_record(&env, "one").unwrap().mode,
        DeployMode::Copy
    );
    assert!(!is_link(
        &fs::symlink_metadata(env.root.join("demo")).unwrap()
    ));
    assert!(env.root.join("demo/SKILL.md").is_file());
}

#[test]
fn an_unmanaged_name_blocks_the_switch_without_taking_it_over() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    fs::create_dir_all(env.root.join("demo")).unwrap();
    fs::write(env.root.join("demo/keep.txt"), b"mine").unwrap();

    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(error.details.as_ref().unwrap()["reason"], "name_conflict");
    assert!(env.root.join("demo/keep.txt").is_file());
    assert!(deployment_record(&env, "one").is_none());
    assert!(env.store.deploy_targets().unwrap().is_empty());
}

#[test]
fn a_file_in_the_way_blocks_the_switch() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    fs::create_dir_all(&env.root).unwrap();
    fs::write(env.root.join("demo"), b"not a directory").unwrap();

    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(error.details.as_ref().unwrap()["reason"], "file_conflict");
    assert_eq!(fs::read(env.root.join("demo")).unwrap(), b"not a directory");
    assert!(env.store.deploy_targets().unwrap().is_empty());
}

#[test]
fn enabling_an_already_deployed_skill_changes_nothing() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    assert!(deploy(&env, "one", true).unwrap().changed);

    let outcome = deploy(&env, "one", true).unwrap();
    assert!(!outcome.changed);
    assert_eq!(outcome.mode, Some(DeployMode::Link));
}

#[test]
fn a_database_failure_removes_the_new_copy_and_keeps_no_marker() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    env.store
        .execute_batch_for_test(
            "CREATE TRIGGER reject_deploy BEFORE INSERT ON deployments
             BEGIN SELECT RAISE(ABORT, 'forced failure'); END;",
        )
        .unwrap();

    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(error.code, ErrorCode::Database);
    assert!(fs::symlink_metadata(env.root.join("demo")).is_err());
    assert!(deployment_record(&env, "one").is_none());
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
}

#[test]
fn the_drawer_reports_deployed_available_and_blocked_entries() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "taken");
    add_skill(&env, "two", "free");
    add_skill(&env, "three", "open");
    add_skill(&env, "four", "blocked-file");
    deploy(&env, "one", true).unwrap();
    fs::create_dir_all(env.root.join("free")).unwrap();
    fs::write(env.root.join("free/keep.txt"), b"mine").unwrap();
    fs::write(env.root.join("blocked-file"), b"mine").unwrap();

    let drawer = service::drawer(&env.store, &env.repo, &env.home, &env.agent).unwrap();
    assert!(!drawer.paused);
    let by_id = |id: &str| {
        drawer
            .candidates
            .iter()
            .find(|candidate| candidate.skill_id == id)
            .unwrap()
    };
    assert_eq!(by_id("one").state, CandidateState::Deployed);
    assert_eq!(by_id("two").state, CandidateState::Blocked);
    assert_eq!(by_id("two").reason.as_deref(), Some("name_conflict"));
    assert_eq!(by_id("three").state, CandidateState::Available);
    assert_eq!(by_id("four").state, CandidateState::Blocked);
    assert_eq!(by_id("four").reason.as_deref(), Some("file_conflict"));
    assert!(deployment_record(&env, "three").is_none());
}

#[test]
fn an_unrecorded_library_link_blocks_a_new_deployment_and_stays_untouched() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    let library = env.repo.skill_path("demo").unwrap();
    fs::create_dir_all(&env.root).unwrap();
    let existing = env.root.join("demo");
    super::link::create(&library, &existing).unwrap();

    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert!(deployment_record(&env, "one").is_none());
    assert!(is_link(&fs::symlink_metadata(&existing).unwrap()));
    assert!(
        env.store
            .deployments_for_root(&env.root)
            .unwrap()
            .is_empty()
    );
    let drawer = service::drawer(&env.store, &env.repo, &env.home, &env.agent).unwrap();
    let candidate = drawer
        .candidates
        .iter()
        .find(|candidate| candidate.skill_id == "one")
        .unwrap();
    assert_eq!(candidate.state, CandidateState::Blocked);
}

#[test]
fn an_unclear_marker_pauses_the_agent_and_blocks_writes() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    let target = env
        .store
        .ensure_global_target(&env.agent, &env.root)
        .unwrap();
    fs::create_dir_all(&env.root).unwrap();
    fs::write(env.root.join("demo"), b"something else").unwrap();
    env.store
        .insert_pending(&PendingDeployment {
            id: "pending-1".to_owned(),
            operation: PendingOperation::Add,
            agent_key: env.agent.clone(),
            target_id: target.id.clone(),
            skill_id: "one".to_owned(),
            dir_name: "demo".to_owned(),
            mode: DeployMode::Link,
            final_path: paths::display(&env.root.join("demo")),
            staging_path: None,
            backup_path: None,
            recovery_failed: false,
            created_at: 1,
        })
        .unwrap();

    let inspection = service::inspect_pending(&env.store, &env.repo, &env.agent).unwrap();
    assert!(inspection.paused);
    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(
        error.details.as_ref().unwrap()["reason"],
        "deployment_paused"
    );
}

#[test]
fn a_leftover_copy_pauses_the_agent_without_changing_anything() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    let target = env
        .store
        .ensure_global_target(&env.agent, &env.root)
        .unwrap();
    fs::create_dir_all(&env.root).unwrap();
    let deployed = env.root.join("demo");
    fs::create_dir_all(&deployed).unwrap();
    fs::write(deployed.join("SKILL.md"), b"leftover").unwrap();
    env.store
        .insert_pending(&PendingDeployment {
            id: "pending-2".to_owned(),
            operation: PendingOperation::Add,
            agent_key: env.agent.clone(),
            target_id: target.id.clone(),
            skill_id: "one".to_owned(),
            dir_name: "demo".to_owned(),
            mode: DeployMode::Copy,
            final_path: paths::display(&deployed),
            staging_path: None,
            backup_path: None,
            recovery_failed: false,
            created_at: 1,
        })
        .unwrap();

    let inspection = service::inspect_pending(&env.store, &env.repo, &env.agent).unwrap();
    assert!(inspection.paused);
    assert_eq!(inspection.notes.len(), 1);
    assert!(deployed.join("SKILL.md").is_file());
    assert_eq!(env.store.pending_deployments(None).unwrap().len(), 1);
    assert!(!env.store.skill_is_deployed("one").unwrap());
}

#[test]
fn an_interrupted_copy_replacement_pauses_and_names_its_backup() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    let record = deployment_record(&env, "one").unwrap();
    let deployed = env.root.join("demo");
    let backup = env.root.join(".skills-manager-backup-test");
    fs::rename(&deployed, &backup).unwrap();
    env.store
        .insert_pending(&PendingDeployment {
            id: "pending-replacement".to_owned(),
            operation: PendingOperation::Add,
            agent_key: env.agent.clone(),
            target_id: record.target_id,
            skill_id: "one".to_owned(),
            dir_name: "demo".to_owned(),
            mode: DeployMode::Copy,
            final_path: paths::display(&deployed),
            staging_path: None,
            backup_path: Some(paths::display(&backup)),
            recovery_failed: false,
            created_at: 1,
        })
        .unwrap();

    let inspection = service::inspect_pending(&env.store, &env.repo, &env.agent).unwrap();
    assert!(inspection.paused);
    assert!(inspection.notes[0].contains(&paths::display(&backup)));
    assert!(backup.join("SKILL.md").is_file());
}

#[test]
fn the_library_summary_names_the_agents_a_skill_is_deployed_to() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();

    let summary = service::library_summary(&env.store).unwrap();
    assert_eq!(summary.len(), 1);
    assert_eq!(summary[0].skill_id, "one");
    assert_eq!(summary[0].agents[0].key, env.agent);
    assert_eq!(summary[0].agents[0].display_name, "Test Agent");
}

#[test]
fn a_link_failure_reports_why_and_leaves_no_marker_or_record() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    super::testing::inject_link_create_failure();

    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(error.code, ErrorCode::Io);
    assert_eq!(error.details.as_ref().unwrap()["reason"], "link_failed");
    assert!(fs::symlink_metadata(env.root.join("demo")).is_err());
    assert!(deployment_record(&env, "one").is_none());
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
}

#[test]
fn a_failed_rollback_keeps_the_marker_and_the_site() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    env.store
        .execute_batch_for_test(
            "CREATE TRIGGER reject_deploy BEFORE INSERT ON deployments
             BEGIN SELECT RAISE(ABORT, 'forced failure'); END;",
        )
        .unwrap();
    super::testing::inject_tree_remove_failure();

    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(error.details.as_ref().unwrap()["reason"], "recovery_failed");
    assert!(env.root.join("demo").is_dir());
    assert!(deployment_record(&env, "one").is_none());
    let pending = env.store.pending_deployments(None).unwrap();
    assert_eq!(pending.len(), 1);
    assert!(pending[0].recovery_failed);

    let inspection = service::inspect_pending(&env.store, &env.repo, &env.agent).unwrap();
    assert!(inspection.paused);
}

#[test]
fn a_backup_that_cannot_be_cleaned_is_a_warning_after_commit() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    super::testing::inject_tree_remove_failure();

    let outcome = deploy(&env, "one", false).unwrap();
    assert!(outcome.changed);
    assert_eq!(outcome.warning.as_deref(), Some("backup_cleanup_failed"));
    assert!(deployment_record(&env, "one").is_none());
    assert!(fs::symlink_metadata(env.root.join("demo")).is_err());
    let backups: Vec<_> = fs::read_dir(&env.root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(super::common::BACKUP_PREFIX))
        .collect();
    assert_eq!(backups.len(), 1);
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
}

#[test]
fn a_deployed_skill_refuses_rename() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    let context = operations::test_context(false);

    let rename = crate::core::library::manage::rename_skill(
        &env.repo, &env.store, "one", "renamed", &context,
    )
    .unwrap_err();
    assert_eq!(rename.details.as_ref().unwrap()["reason"], "deployed");
}

#[test]
fn deleting_a_deployed_skill_retracts_its_link() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    // A virtualized volume can hide the junction target from the process, so
    // the delete is checked only where the link resolves to its Skill.
    if super::authorize::classify(
        &env.root.join("demo"),
        Some(&env.repo.skill_path("demo").unwrap()),
    ) != EntryState::LinkToSkill
    {
        return;
    }
    let context = operations::test_context(false);

    let report = crate::core::library::manage::delete_skills(
        &env.repo,
        &env.store,
        &["one".to_owned()],
        false,
        &context,
    )
    .unwrap();

    assert!(report.failed.is_empty(), "{:?}", report.failed);
    assert_eq!(report.deleted.len(), 1);
    assert!(fs::symlink_metadata(env.root.join("demo")).is_err());
    assert!(deployment_record(&env, "one").is_none());
    assert!(env.store.skill("one").unwrap().is_none());
    assert!(!env.repo.skill_path("demo").unwrap().exists());
}

#[test]
fn deleting_a_deployed_skill_retracts_its_copy() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    assert!(env.root.join("demo").join("SKILL.md").is_file());
    let context = operations::test_context(false);

    let report = crate::core::library::manage::delete_skills(
        &env.repo,
        &env.store,
        &["one".to_owned()],
        false,
        &context,
    )
    .unwrap();

    assert_eq!(report.deleted.len(), 1);
    assert!(report.failed.is_empty());
    assert!(fs::symlink_metadata(env.root.join("demo")).is_err());
    assert!(deployment_record(&env, "one").is_none());
    assert!(!env.repo.skill_path("demo").unwrap().exists());
}

#[test]
fn a_changed_copy_refuses_deleting_its_skill() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    fs::write(
        env.root.join("demo").join("SKILL.md"),
        "---\nname: demo\ndescription: Demo\n---\nedited\n",
    )
    .unwrap();
    let context = operations::test_context(false);

    let report = crate::core::library::manage::delete_skills(
        &env.repo,
        &env.store,
        &["one".to_owned()],
        false,
        &context,
    )
    .unwrap();

    assert!(report.deleted.is_empty());
    assert_eq!(
        report.failed[0].error.details.as_ref().unwrap()["reason"],
        "copy_modified"
    );
    assert!(env.root.join("demo").join("SKILL.md").is_file());
    assert!(deployment_record(&env, "one").is_some());
    assert!(env.store.skill("one").unwrap().is_some());
    assert!(
        env.repo
            .skill_path("demo")
            .unwrap()
            .join("SKILL.md")
            .is_file()
    );
}

#[test]
fn deleting_a_skill_whose_deployment_is_gone_clears_the_record() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    super::link::remove(&env.root.join("demo")).unwrap();
    let context = operations::test_context(false);

    let report = crate::core::library::manage::delete_skills(
        &env.repo,
        &env.store,
        &["one".to_owned()],
        false,
        &context,
    )
    .unwrap();

    assert_eq!(report.deleted.len(), 1);
    assert!(deployment_record(&env, "one").is_none());
    assert!(env.store.skill("one").unwrap().is_none());
}

#[test]
fn changing_an_agent_path_releases_links_and_unfinished_markers() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    let record = deployment_record(&env, "one").unwrap();
    env.store
        .insert_pending(&PendingDeployment {
            id: "pending-left".to_owned(),
            operation: PendingOperation::Add,
            agent_key: env.agent.clone(),
            target_id: record.target_id.clone(),
            skill_id: "one".to_owned(),
            dir_name: "demo".to_owned(),
            mode: DeployMode::Link,
            final_path: paths::display(&env.root.join("demo")),
            staging_path: None,
            backup_path: None,
            recovery_failed: false,
            created_at: 1,
        })
        .unwrap();

    let new_root = env.root.parent().unwrap().join("new-skills");
    change_path(&env, &new_root);

    let deployed = env.root.join("demo");
    // A virtualized volume can hide the junction target; the record is still released.
    if super::authorize::classify(&deployed, Some(&env.repo.skill_path("demo").unwrap()))
        == EntryState::LinkToSkill
    {
        assert!(fs::symlink_metadata(&deployed).is_err());
    }
    assert!(
        env.repo
            .skill_path("demo")
            .unwrap()
            .join("SKILL.md")
            .is_file()
    );
    assert!(env.store.deployment_summary().unwrap().is_empty());
    assert!(!env.store.skill_is_deployed("one").unwrap());
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
    let targets = env.store.deploy_targets().unwrap();
    assert_eq!(targets.len(), 1);
    assert!(paths::same_path(
        Path::new(&targets[0].root_path),
        &new_root
    ));

    let outcome = deploy(&env, "one", true).unwrap();
    assert!(outcome.changed);
    assert!(is_link(
        &fs::symlink_metadata(new_root.join("demo")).unwrap()
    ));
}

#[cfg(windows)]
#[test]
fn changing_only_an_agent_path_case_keeps_its_deployments() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    let before = deployment_record(&env, "one").unwrap();
    let renamed = env.root.with_file_name("AGENT-SKILLS");

    change_path(&env, &renamed);

    let after = deployment_record(&env, "one").unwrap();
    assert_eq!(after.target_id, before.target_id);
    assert!(env.store.skill_is_deployed("one").unwrap());
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
    assert!(is_link(
        &fs::symlink_metadata(renamed.join("demo")).unwrap()
    ));
}

#[test]
fn changing_an_agent_path_removes_clean_copies_and_keeps_modified_ones() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "clean");
    add_skill(&env, "two", "changed");
    deploy(&env, "one", true).unwrap();
    deploy(&env, "two", true).unwrap();
    fs::write(env.root.join("changed/SKILL.md"), b"mine").unwrap();

    let new_root = env.root.parent().unwrap().join("new-skills");
    change_path(&env, &new_root);

    assert!(fs::symlink_metadata(env.root.join("clean")).is_err());
    assert_eq!(
        fs::read(env.root.join("changed/SKILL.md")).unwrap(),
        b"mine"
    );
    assert!(env.store.deployment_summary().unwrap().is_empty());
    assert!(!env.store.skill_is_deployed("one").unwrap());
    assert!(!env.store.skill_is_deployed("two").unwrap());
    assert!(env.store.pending_deployments(None).unwrap().is_empty());
}

#[test]
fn deployment_writes_wait_for_the_local_lane() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    let queue = OperationQueue::new();
    let log = Arc::new(Mutex::new(Vec::<&'static str>::new()));
    let (started_sender, started_receiver) = mpsc::channel();
    let (release_sender, release_receiver) = mpsc::channel();

    let blocking_store = env.store.clone();
    let blocking_log = log.clone();
    let blocking_queue = queue.clone();
    let blocking = thread::spawn(move || {
        blocking_queue
            .run_in_maintenance(move || {
                let _ = blocking_store.settings();
                blocking_log.lock().unwrap().push("local");
                started_sender.send(()).unwrap();
                release_receiver.recv().unwrap();
                Ok(())
            })
            .unwrap();
    });
    started_receiver.recv().unwrap();

    let job_store = env.store.clone();
    let job_repo = env.repo.clone();
    let job_home = env.home.clone();
    let job_agent = env.agent.clone();
    let deploy_log = log.clone();
    let deployer = thread::spawn(move || {
        queue
            .run_local(move |context| {
                let outcome = service::set(
                    &job_store,
                    &job_repo,
                    &job_home,
                    service::DeploymentRequest {
                        agent_key: &job_agent,
                        skill_id: "one",
                        enabled: true,
                        mode: None,
                    },
                    &context,
                )?;
                deploy_log.lock().unwrap().push("deploy");
                Ok(outcome)
            })
            .unwrap()
    });

    thread::sleep(std::time::Duration::from_millis(200));
    assert!(fs::symlink_metadata(env.root.join("demo")).is_err());
    release_sender.send(()).unwrap();
    blocking.join().unwrap();
    let outcome = deployer.join().unwrap();
    assert!(outcome.changed);

    assert_eq!(*log.lock().unwrap(), ["local", "deploy"]);
    assert!(is_link(
        &fs::symlink_metadata(env.root.join("demo")).unwrap()
    ));
    assert!(deployment_record(&env, "one").is_some());
}

#[test]
fn classification_of_a_plain_directory_is_not_a_link() {
    let temp = TempDir::new();
    let root = temp.path().join("skill");
    fs::create_dir_all(&root).unwrap();
    assert_eq!(authorize_entry(&root, &root), EntryState::RealDirectory);
}

fn authorize_entry(path: &Path, skill_root: &Path) -> EntryState {
    super::authorize::classify(path, Some(skill_root))
}

#[test]
fn an_update_refreshes_a_clean_deployed_copy() {
    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    let before = deployment_record(&env, "one").unwrap().deployed_hash;

    fs::write(
        env.repo.skill_path("demo").unwrap().join("SKILL.md"),
        b"new body\n",
    )
    .unwrap();

    service::ensure_copies_unmodified(&env.store, "one").unwrap();
    let context = operations::test_context(false);
    let failures = service::refresh_copies(&env.store, &env.repo, &skill, &context).unwrap();
    assert!(failures.is_empty());
    assert_eq!(
        fs::read(env.root.join("demo/SKILL.md")).unwrap(),
        b"new body\n"
    );
    let after = deployment_record(&env, "one").unwrap().deployed_hash;
    assert!(before.is_some());
    assert_ne!(before, after);

    // A second pass finds nothing to do.
    let failures = service::refresh_copies(&env.store, &env.repo, &skill, &context).unwrap();
    assert!(failures.is_empty());
}

#[test]
fn an_update_refuses_while_a_deployed_copy_was_changed() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    fs::write(env.root.join("demo/SKILL.md"), b"mine\n").unwrap();

    let error = service::ensure_copies_unmodified(&env.store, "one").unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(error.details.as_ref().unwrap()["reason"], "copy_modified");
}
