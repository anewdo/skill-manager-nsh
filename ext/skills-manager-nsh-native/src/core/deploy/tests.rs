use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::authorize::EntryState;
use super::baseline;
use super::refresh;
use super::service;
use crate::core::agents::common::is_link;
use crate::core::agents::{config as agent_config, paths};
use crate::core::central_repo::CentralRepo;
use crate::core::content_identity::content_hash;
use crate::core::error::ErrorCode;
use crate::core::model::{
    AgentRecord, DeployMode, DeployScope, InstalledSkill, LocalState, PendingDeployment,
    PendingOperation, UpdateState,
};
use crate::core::operations;
use crate::core::storage;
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
    let temp = TempDir::new();
    let root = temp.path().join("agent-skills");
    build_env(mode, temp, root)
}

fn project_env(mode: DeployMode) -> Env {
    let temp = TempDir::new();
    let root = temp.path().join("home").join(".test-agent").join("skills");
    build_env(mode, temp, root)
}

fn build_env(mode: DeployMode, temp: TempDir, root: PathBuf) -> Env {
    let repo = CentralRepo::new(temp.path().join("data"));
    repo.ensure().unwrap();
    let store = Arc::new(Store::open_with_home(&repo, &temp.path().join("home")).unwrap());
    let mut settings = store.settings().unwrap();
    settings.deploy_mode = mode;
    store.save_settings(&settings).unwrap();

    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let agent = "test_agent".to_owned();
    store
        .insert_agent(&AgentRecord {
            key: agent.clone(),
            display_name: "Test Agent".to_owned(),
            global_skills_path: paths::display(&root),
            project_skills_path: None,
        })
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
        protection_hash: Some(hash.clone()),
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
    deploy_global_for(env, &env.agent, skill_id, enabled, mode)
}

fn deploy_global_for(
    env: &Env,
    agent_key: &str,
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
            agent_key,
            skill_id,
            enabled,
            mode: mode.unwrap_or_else(|| env.store.settings().unwrap().deploy_mode),
            scope: service::DeploymentScope::Global,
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

fn project_patch(relative: &str) -> agent_config::AgentPatch {
    agent_config::AgentPatch {
        project_skills_path: Some(Some(relative.to_owned())),
        ..Default::default()
    }
}

fn global_patch(path: &Path) -> agent_config::AgentPatch {
    agent_config::AgentPatch {
        global_skills_path: Some(paths::display(path)),
        ..Default::default()
    }
}

fn change_path(env: &Env, new_root: &Path) {
    agent_config::update(
        &env.store,
        &env.repo,
        &env.home,
        &env.agent,
        global_patch(new_root),
    )
    .unwrap();
}

fn deployed_project(mode: DeployMode) -> (Env, InstalledSkill, String) {
    let env = project_env(mode);
    let project = env._temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let project_root = paths::display(&project);
    let skill = add_skill(&env, "demo-id", "demo");
    deploy_project(&env, &skill.id, true, &project_root).unwrap();
    (env, skill, project_root)
}

fn deploy_project(
    env: &Env,
    skill_id: &str,
    enabled: bool,
    project_root: &str,
) -> crate::core::error::Result<super::common::DeploymentOutcome> {
    deploy_project_for(env, &env.agent, skill_id, enabled, project_root)
}

fn deploy_project_for(
    env: &Env,
    agent_key: &str,
    skill_id: &str,
    enabled: bool,
    project_root: &str,
) -> crate::core::error::Result<super::common::DeploymentOutcome> {
    let context = operations::test_context(false);
    service::set(
        &env.store,
        &env.repo,
        &env.home,
        service::DeploymentRequest {
            agent_key,
            skill_id,
            enabled,
            mode: env.store.settings().unwrap().deploy_mode,
            scope: service::DeploymentScope::Project {
                project_root: project_root.to_owned(),
            },
        },
        &context,
    )
}

#[test]
fn data_directory_move_preserves_library_settings_presets_and_deployments() {
    let (env, skill, project) = deployed_project(DeployMode::Link);
    deploy(&env, &skill.id, true).unwrap();
    let copied = add_skill(&env, "copy-id", "copied");
    deploy_with_mode(&env, &copied.id, true, Some(DeployMode::Copy)).unwrap();
    let dest = env._temp.path().join("新目录");
    fs::create_dir(&dest).unwrap();
    let base = env.repo.root();
    storage::schedule(base, &env.repo, &env.store, Some(&dest)).unwrap();
    assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
    let preset = env.store.insert_preset("Daily", "daily").unwrap();
    env.store.add_preset_skill(&preset.id, &skill.id).unwrap();
    let mut settings = env.store.settings().unwrap();
    settings.theme = crate::core::model::Theme::Dark;
    env.store.save_settings(&settings).unwrap();
    let old = env.repo.skill_path("demo").unwrap();
    fs::write(old.join("文件.txt"), "最新内容").unwrap();
    let moved = storage::open(base).unwrap();
    assert_eq!(moved.failure, None);
    assert!(paths::same_path(moved.repo.root(), &dest));
    assert!(moved.pending.is_none());
    assert_eq!(moved.store.settings().unwrap(), settings);
    assert_eq!(
        moved.store.preset_skill_ids(&preset.id).unwrap(),
        [skill.id]
    );
    let new = moved.repo.skill_path("demo").unwrap();
    assert_eq!(
        fs::read_to_string(new.join("文件.txt")).unwrap(),
        "最新内容"
    );
    assert!(old.join("文件.txt").is_file());
    assert!(super::link::points_to(&env.root.join("demo"), &new).unwrap());
    let project_link = Path::new(&project).join(".test-agent/skills/demo");
    assert!(super::link::points_to(&project_link, &new).unwrap());
    assert!(!is_link(
        &fs::symlink_metadata(env.root.join("copied")).unwrap()
    ));
    drop(moved);
    let reopened = storage::open(base).unwrap();
    assert!(paths::same_path(reopened.repo.root(), &dest));
    assert_eq!(reopened.store.list_skills().unwrap().len(), 2);
}

#[test]
fn data_directory_move_rechecks_destination_and_can_be_cancelled() {
    let env = env(DeployMode::Link);
    let base = env.repo.root();
    let dest = env._temp.path().join("other");
    fs::create_dir_all(&dest).unwrap();
    let schedule = |target: Option<&Path>| storage::schedule(base, &env.repo, &env.store, target);
    assert!(schedule(Some(&env.repo.skills_root())).is_err());
    fs::create_dir_all(&env.root).unwrap();
    assert!(schedule(Some(&env.root)).is_err());
    schedule(Some(&dest)).unwrap();
    let sentinel = dest.join("keep.txt");
    fs::write(&sentinel, "keep").unwrap();
    let failed = storage::open(base).unwrap();
    assert!(failed.failure.is_some());
    assert_eq!(failed.repo.root(), base);
    assert_eq!(fs::read_to_string(&sentinel).unwrap(), "keep");
    assert!(schedule(Some(&dest)).is_err());
    schedule(None).unwrap();
    assert!(storage::open(base).unwrap().pending.is_none());
}

#[test]
fn data_directory_move_retries_failed_links_and_respects_replaced_entries() {
    let env = env(DeployMode::Link);
    for name in ["demo", "replaced"] {
        add_skill(&env, name, name);
        deploy(&env, name, true).unwrap();
    }
    let replaced = env.root.join("replaced");
    super::link::remove(&replaced).unwrap();
    fs::create_dir(&replaced).unwrap();
    let dest = env._temp.path().join("other");
    fs::create_dir(&dest).unwrap();
    let base = env.repo.root();
    storage::schedule(base, &env.repo, &env.store, Some(&dest)).unwrap();
    super::testing::inject_link_create_failure();
    let moved = storage::open(base).unwrap();
    assert!(moved.relink_pending);
    let entry = env.root.join("demo");
    assert!(super::link::points_to(&entry, &env.repo.skill_path("demo").unwrap()).unwrap());
    drop(moved);
    let reopened = storage::open(base).unwrap();
    assert!(!reopened.relink_pending);
    assert!(super::link::points_to(&entry, &reopened.repo.skill_path("demo").unwrap()).unwrap());
    assert!(!is_link(&fs::symlink_metadata(replaced).unwrap()));
}

#[test]
fn project_deployment_uses_project_root_and_derives_relative_path() {
    let env = project_env(DeployMode::Link);
    let project = env._temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let project_root = paths::display(&project);
    let skill = add_skill(&env, "demo-id", "demo");

    let outcome = deploy_project(&env, &skill.id, true, &project_root).unwrap();
    assert!(outcome.changed);
    let deployed = project.join(".test-agent").join("skills").join("demo");
    assert!(fs::symlink_metadata(&deployed).is_ok());

    let targets = env.store.project_targets_for_agent(&env.agent).unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].scope, DeployScope::Project);
    assert_eq!(
        targets[0].project_root.as_deref(),
        Some(project_root.as_str())
    );
    assert_eq!(
        targets[0].root_path,
        paths::display(&project.join(".test-agent").join("skills"))
    );

    deploy_project(&env, &skill.id, false, &project_root).unwrap();
    assert!(fs::symlink_metadata(&deployed).is_err());
}

#[test]
fn changing_project_path_releases_project_deployments() {
    let (env, skill, project_root) = deployed_project(DeployMode::Copy);
    let project = std::path::Path::new(&project_root);
    let deployed = project.join(".test-agent").join("skills").join("demo");
    assert!(deployed.exists());

    agent_config::update(
        &env.store,
        &env.repo,
        &env.home,
        &env.agent,
        project_patch(".moved/skills"),
    )
    .unwrap();

    assert!(!deployed.exists());
    assert!(
        env.store
            .project_targets_for_agent(&env.agent)
            .unwrap()
            .is_empty()
    );
    assert!(!env.store.skill_is_deployed(&skill.id).unwrap());
    assert!(
        env.store
            .deploy_targets()
            .unwrap()
            .iter()
            .all(|target| target.scope == DeployScope::Global)
    );
}

#[test]
fn changing_derived_global_path_releases_project_deployments() {
    let (env, skill, project_root) = deployed_project(DeployMode::Link);
    let deployed = std::path::Path::new(&project_root)
        .join(".test-agent")
        .join("skills")
        .join("demo");
    assert!(fs::symlink_metadata(&deployed).is_ok());

    agent_config::update(
        &env.store,
        &env.repo,
        &env.home,
        &env.agent,
        global_patch(&env.home.join(".other").join("skills")),
    )
    .unwrap();

    assert!(fs::symlink_metadata(&deployed).is_err());
    assert!(
        env.store
            .project_targets_for_agent(&env.agent)
            .unwrap()
            .is_empty()
    );
    assert!(!env.store.skill_is_deployed(&skill.id).unwrap());
}

#[test]
fn writing_the_derived_project_path_explicitly_keeps_its_deployments() {
    let (env, _skill, _project_root) = deployed_project(DeployMode::Link);

    agent_config::update(
        &env.store,
        &env.repo,
        &env.home,
        &env.agent,
        project_patch(".test-agent/skills"),
    )
    .unwrap();

    assert_eq!(
        env.store
            .project_targets_for_agent(&env.agent)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn deleting_an_agent_releases_its_project_deployments() {
    let (env, skill, project_root) = deployed_project(DeployMode::Copy);
    let deployed = std::path::Path::new(&project_root)
        .join(".test-agent")
        .join("skills")
        .join("demo");
    assert!(deployed.exists());

    agent_config::delete(&env.store, &env.repo, &env.agent).unwrap();

    assert!(!deployed.exists());
    assert!(!env.store.skill_is_deployed(&skill.id).unwrap());
    assert!(env.store.deploy_targets().unwrap().is_empty());
}

#[test]
fn shared_project_target_keeps_other_agent_state_when_one_agent_moves() {
    let env = project_env(DeployMode::Link);
    let project = env._temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let project_root = paths::display(&project);
    let skill = add_skill(&env, "demo-id", "demo");

    deploy_project_for(&env, &env.agent, &skill.id, true, &project_root).unwrap();
    let other = "second_agent".to_owned();
    env.store
        .insert_agent(&AgentRecord {
            key: other.clone(),
            display_name: "Second Agent".to_owned(),
            global_skills_path: paths::display(&env.home.join(".second-agent").join("skills")),
            project_skills_path: Some(".test-agent/skills".to_owned()),
        })
        .unwrap();
    let target = env
        .store
        .project_targets_for_agent(&other)
        .unwrap()
        .remove(0);

    assert_eq!(
        env.store.target_agents(&target.id).unwrap(),
        [other.clone(), env.agent.clone()]
    );

    agent_config::update(
        &env.store,
        &env.repo,
        &env.home,
        &env.agent,
        project_patch(".moved/skills"),
    )
    .unwrap();

    assert!(
        env.store
            .project_targets_for_agent(&env.agent)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        env.store.deploy_target(&target.id).unwrap(),
        Some(target.clone())
    );
    assert_eq!(
        env.store.target_agents(&target.id).unwrap(),
        vec![other.clone()]
    );
    assert!(
        env.store
            .deployment_record(&target.id, &skill.id)
            .unwrap()
            .is_some()
    );
    assert!(fs::symlink_metadata(project.join(".test-agent").join("skills").join("demo")).is_ok());
    assert!(
        deploy_project_for(&env, &other, &skill.id, false, &project_root)
            .unwrap()
            .changed
    );
    assert!(
        env.store
            .deployment_record(&target.id, &skill.id)
            .unwrap()
            .is_none()
    );
    assert!(fs::symlink_metadata(project.join(".test-agent/skills/demo")).is_err());
}

#[test]
fn project_skills_root_matching_global_is_refused() {
    let env = project_env(DeployMode::Link);
    let skill = add_skill(&env, "demo-id", "demo");
    let error = deploy_project(&env, &skill.id, true, &paths::display(&env.home)).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidPath);
    let details = error.details.as_ref().unwrap();
    assert_eq!(details["field"], "project_root");
    assert_eq!(details["reason"], "overlaps_global");
}

#[test]
fn shared_project_root_checks_all_global_agents_regardless_of_entry_or_visibility() {
    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    let home = paths::display(&env.home);
    for hidden in ["trae", "trae_cn"] {
        let mut settings = env.store.settings().unwrap();
        settings.hidden_agents = vec![hidden.to_owned()];
        env.store.save_settings(&settings).unwrap();
        for agent in ["trae_cn", "trae"] {
            let before = env.store.deploy_targets().unwrap();
            let error = deploy_project_for(&env, agent, &skill.id, true, &home).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidPath);
            assert_eq!(error.details.as_ref().unwrap()["reason"], "overlaps_global");
            assert_eq!(env.store.deploy_targets().unwrap(), before);
            assert!(!env.home.join(".trae/skills/demo").exists());
        }
    }
    let project = env._temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let shared = project.join(".trae/skills");
    env.store
        .insert_agent(&AgentRecord {
            key: "hidden_custom".to_owned(),
            display_name: "Hidden".to_owned(),
            global_skills_path: paths::display(&shared),
            project_skills_path: None,
        })
        .unwrap();
    let mut settings = env.store.settings().unwrap();
    settings.hidden_agents = vec!["hidden_custom".to_owned()];
    env.store.save_settings(&settings).unwrap();
    for agent in ["trae", "trae_cn"] {
        let error = deploy_project_for(&env, agent, &skill.id, true, &paths::display(&project))
            .unwrap_err();
        assert_eq!(error.details.as_ref().unwrap()["reason"], "overlaps_global");
    }
    assert!(!shared.exists());
    assert!(
        env.store
            .deployment_records_for_skill(&skill.id)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn reusing_a_root_in_another_scope_is_refused() {
    let env = project_env(DeployMode::Link);
    let project = env._temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let project_root = paths::display(&project);
    let root = project.join(".test-agent").join("skills");
    env.store
        .ensure_target(&root, DeployScope::Project, Some(&project_root))
        .unwrap();

    let error = env
        .store
        .ensure_target(&root, DeployScope::Global, None)
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    let details = error.details.as_ref().unwrap();
    assert_eq!(details["reason"], "scope_mismatch");
    assert_eq!(details["field"], "global");
    assert_eq!(details["scope"], "project");
}

#[test]
fn deleting_a_member_keeps_the_shared_root_and_its_preset() {
    use crate::core::presets::service::{self as presets, PresetDeploymentRequest};

    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "demo-id", "demo");
    let preset = presets::create_preset(&env.store, "Shared").unwrap();
    env.store.add_preset_skill(&preset.id, &skill.id).unwrap();
    let toggle = |agent_key: &str, enabled| {
        presets::set_preset_enabled(
            &env.store,
            &env.repo,
            &env.home,
            PresetDeploymentRequest {
                agent_key,
                preset_id: &preset.id,
                enabled,
                scope: service::DeploymentScope::Global,
            },
            &operations::test_context(false),
        )
        .unwrap()
    };
    assert_eq!(toggle(&env.agent, true).changed, 1);
    let target = env
        .store
        .global_target_for_agent(&env.agent)
        .unwrap()
        .unwrap();
    let other = agent_config::create(
        &env.store,
        &env.repo,
        &env.home,
        agent_config::AgentDraft {
            display_name: "Other".to_owned(),
            global_skills_path: paths::display(&env.root),
            project_skills_path: None,
        },
    )
    .unwrap();
    assert_eq!(env.store.target_agents(&target.id).unwrap().len(), 2);

    let report = agent_config::delete(&env.store, &env.repo, &env.agent).unwrap();
    assert!(!report.changed && report.failures.is_empty());
    assert_eq!(
        env.store.target_agents(&target.id).unwrap(),
        std::slice::from_ref(&other.key)
    );
    assert_eq!(
        env.store.preset_targets(&preset.id).unwrap(),
        std::slice::from_ref(&target.id)
    );
    assert!(
        env.store
            .deployment_record(&target.id, &skill.id)
            .unwrap()
            .is_some()
    );
    assert!(env.root.join("demo/SKILL.md").is_file());

    assert_eq!(toggle(&other.key, false).changed, 1);
    assert!(
        env.store
            .deployment_record(&target.id, &skill.id)
            .unwrap()
            .is_none()
    );
    assert!(env.store.preset_targets(&preset.id).unwrap().is_empty());
    assert!(!env.root.join("demo").exists());
    assert_eq!(toggle(&other.key, true).changed, 1);
    agent_config::delete(&env.store, &env.repo, &other.key).unwrap();
    assert!(env.store.deploy_target(&target.id).unwrap().is_none());
    assert!(env.store.preset_targets(&preset.id).unwrap().is_empty());
    assert!(!env.root.join("demo").exists());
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
    assert!(env.store.pending_deployments().unwrap().is_empty());
}

fn clear_dangling(env: &Env, name: &str) -> crate::core::error::Result<Option<String>> {
    super::cleanup::clear_dangling_link(
        &env.store,
        &env.repo,
        &env.home,
        super::cleanup::ClearDanglingRequest {
            agent_key: &env.agent,
            scope: service::DeploymentScope::Global,
            expected_root: &env.root,
            dir_name: name,
        },
        &operations::test_context(false),
    )
}

#[test]
fn explicit_dangling_cleanup_keeps_other_entries_and_does_not_enable_automatic_overwrite() {
    let env = env(DeployMode::Link);
    let skill = add_skill(&env, "one", "broken");
    fs::create_dir_all(&env.root).unwrap();
    let target = env._temp.path().join("external");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("keep.txt"), b"external").unwrap();
    let broken = env.root.join("broken");
    super::link::create(&target, &broken).unwrap();
    let moved = env._temp.path().join("moved");
    fs::rename(&target, &moved).unwrap();
    super::link::create(&moved, &env.root.join("valid")).unwrap();
    fs::write(env.root.join("file.txt"), b"file").unwrap();
    fs::create_dir(env.root.join("directory")).unwrap();
    assert_eq!(
        deploy(&env, &skill.id, true).unwrap_err().details.unwrap()["reason"],
        "dangling_link"
    );
    assert!(clear_dangling(&env, "broken").unwrap().is_none());
    assert!(fs::symlink_metadata(&broken).is_err());
    for name in ["valid", "file.txt", "directory", "missing"] {
        assert_eq!(
            clear_dangling(&env, name).unwrap_err().details.unwrap()["reason"],
            "link_not_dangling"
        );
    }
    assert!(env.root.join("valid/keep.txt").is_file());
    assert_eq!(fs::read(moved.join("keep.txt")).unwrap(), b"external");
    assert_eq!(fs::read(env.root.join("file.txt")).unwrap(), b"file");
    assert!(env.root.join("directory").is_dir());
    deploy(&env, &skill.id, true).unwrap();
    assert!(deployment_record(&env, &skill.id).is_some());
}

#[test]
fn dangling_cleanup_rechecks_restored_links_scope_and_direct_child_ownership() {
    let env = env(DeployMode::Link);
    fs::create_dir_all(&env.root).unwrap();
    let target = env._temp.path().join("external");
    fs::create_dir(&target).unwrap();
    let broken = env.root.join("broken");
    super::link::create(&target, &broken).unwrap();
    let moved = env._temp.path().join("moved");
    fs::rename(&target, &moved).unwrap();
    fs::rename(&moved, &target).unwrap();
    assert_eq!(
        clear_dangling(&env, "broken").unwrap_err().details.unwrap()["reason"],
        "link_not_dangling"
    );
    for name in [
        "",
        ".",
        "..",
        "../broken",
        "folder/broken",
        "folder\\broken",
        "C:\\broken",
        "/broken",
    ] {
        assert_eq!(
            clear_dangling(&env, name).unwrap_err().code,
            ErrorCode::UnsafePath
        );
    }
    let other_root = env._temp.path().join("new-skills");
    env.store
        .update_agent(&AgentRecord {
            key: env.agent.clone(),
            display_name: "Test Agent".to_owned(),
            global_skills_path: paths::display(&other_root),
            project_skills_path: None,
        })
        .unwrap();
    assert_eq!(
        clear_dangling(&env, "broken").unwrap_err().details.unwrap()["reason"],
        "agent_root_changed"
    );
    assert!(is_link(&fs::symlink_metadata(&broken).unwrap()));
}

#[test]
fn dangling_cleanup_clears_a_copy_record_only_on_explicit_request() {
    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    deploy(&env, &skill.id, true).unwrap();
    let deployed = env.root.join("demo");
    fs::remove_dir_all(&deployed).unwrap();
    let external = env._temp.path().join("external");
    fs::create_dir(&external).unwrap();
    super::link::create(&external, &deployed).unwrap();
    fs::rename(&external, env._temp.path().join("moved")).unwrap();
    let error = crate::core::library::manage::delete_skill(
        &env.repo,
        &env.store,
        &skill.id,
        false,
        &operations::test_context(false),
    )
    .unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "dangling_link");
    assert!(env.store.skill(&skill.id).unwrap().is_some());
    clear_dangling(&env, "demo").unwrap();
    assert!(deployment_record(&env, &skill.id).is_none());
    assert!(fs::symlink_metadata(&deployed).is_err());
    assert!(
        env.repo
            .skill_path("demo")
            .unwrap()
            .join("SKILL.md")
            .is_file()
    );
}

#[test]
fn dangling_cleanup_database_failure_restores_the_actual_external_target() {
    let env = env(DeployMode::Link);
    let skill = add_skill(&env, "one", "demo");
    deploy(&env, &skill.id, true).unwrap();
    let deployed = env.root.join("demo");
    super::link::remove(&deployed).unwrap();
    let external = env._temp.path().join("external");
    fs::create_dir(&external).unwrap();
    super::link::create(&external, &deployed).unwrap();
    fs::rename(&external, env._temp.path().join("moved")).unwrap();
    let actual_target = super::link::target_of(&deployed).unwrap();
    env.store.execute_batch_for_test("CREATE TRIGGER refuse_remove BEFORE DELETE ON deployments BEGIN SELECT RAISE(ABORT, 'refused'); END;").unwrap();
    assert_eq!(
        clear_dangling(&env, "demo").unwrap_err().code,
        ErrorCode::Database
    );
    assert_eq!(super::link::target_of(&deployed).unwrap(), actual_target);
    assert!(deployment_record(&env, &skill.id).is_some());
    assert!(env.store.pending_deployments().unwrap().is_empty());
    env.store
        .execute_batch_for_test("DROP TRIGGER refuse_remove;")
        .unwrap();
    clear_dangling(&env, "demo").unwrap();
    assert!(deployment_record(&env, &skill.id).is_none());
    assert!(fs::symlink_metadata(deployed).is_err());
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
    let target = env.store.target_for_root(&env.root).unwrap().unwrap();
    let error = service::set_on_target(
        &env.store,
        &env.repo,
        &target,
        "one",
        false,
        &operations::test_context(false),
    )
    .unwrap_err();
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
fn copy_refresh_reports_the_preserved_backup_when_rollback_fails() {
    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    let source = env.repo.skill_path("demo").unwrap();
    fs::write(source.join("script.py"), b"initial").unwrap();
    deploy(&env, "one", true).unwrap();
    let initial = deployment_record(&env, "one").unwrap();
    fs::write(source.join("script.py"), b"updated").unwrap();
    env.store.execute_batch_for_test("CREATE TRIGGER refuse_copy BEFORE UPDATE ON deployments BEGIN SELECT RAISE(ABORT, 'refused'); END;").unwrap();
    super::testing::inject_tree_remove_failure();

    let failures = refresh::refresh_copies(
        &env.store,
        &env.repo,
        &skill,
        &operations::test_context(false),
    )
    .unwrap();

    assert_eq!(failures.len(), 1);
    let pending = env.store.pending_deployments().unwrap();
    assert_eq!(pending.len(), 1);
    assert!(pending[0].recovery_failed);
    assert_eq!(
        pending[0].backup_path.as_deref(),
        Some(failures[0].path.as_str())
    );
    assert_eq!(
        fs::read(Path::new(&failures[0].path).join("script.py")).unwrap(),
        b"initial"
    );
    assert_eq!(
        fs::read(env.root.join("demo/script.py")).unwrap(),
        b"updated"
    );
    assert_eq!(deployment_record(&env, "one").unwrap(), initial);
}

#[test]
fn resource_copy_protection_and_complete_version_refresh_survive_retry() {
    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    let source = env.repo.skill_path("demo").unwrap();
    fs::write(source.join("image.SVG"), b"first").unwrap();
    fs::write(source.join("script.py"), b"first").unwrap();
    deploy(&env, "one", true).unwrap();
    let deployed = env.root.join("demo");
    let initial = deployment_record(&env, "one").unwrap();
    fs::write(deployed.join("image.SVG"), b"local").unwrap();
    refresh::ensure_copies_unmodified(&env.store, "one").unwrap();
    fs::rename(deployed.join("image.SVG"), deployed.join("renamed.SVG")).unwrap();
    assert!(refresh::ensure_copies_unmodified(&env.store, "one").is_err());
    fs::rename(deployed.join("renamed.SVG"), deployed.join("image.SVG")).unwrap();
    fs::write(deployed.join("image.SVG"), b"larger").unwrap();
    assert!(refresh::ensure_copies_unmodified(&env.store, "one").is_err());
    fs::write(deployed.join("image.SVG"), b"local").unwrap();
    fs::write(deployed.join("script.py"), b"other").unwrap();
    assert!(refresh::ensure_copies_unmodified(&env.store, "one").is_err());
    fs::write(deployed.join("script.py"), b"first").unwrap();
    fs::write(source.join("image.SVG"), b"newer").unwrap();
    env.store.execute_batch_for_test("CREATE TRIGGER refuse_copy BEFORE UPDATE ON deployments BEGIN SELECT RAISE(ABORT, 'refused'); END;").unwrap();
    let context = operations::test_context(false);
    assert_eq!(
        refresh::refresh_copies(&env.store, &env.repo, &skill, &context)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(fs::read(deployed.join("image.SVG")).unwrap(), b"local");
    assert_eq!(deployment_record(&env, "one").unwrap(), initial);
    env.store
        .execute_batch_for_test("DROP TRIGGER refuse_copy;")
        .unwrap();
    assert!(
        refresh::refresh_copies(&env.store, &env.repo, &skill, &context)
            .unwrap()
            .is_empty()
    );
    assert_eq!(fs::read(deployed.join("image.SVG")).unwrap(), b"newer");
    let refreshed = deployment_record(&env, "one").unwrap();
    assert_eq!(initial.deployed_hash, refreshed.deployed_hash);
    assert_ne!(
        initial.deployed_version_hash,
        refreshed.deployed_version_hash
    );
    fs::write(deployed.join("image.SVG"), b"local").unwrap();
    deploy(&env, "one", false).unwrap();
    assert!(!deployed.exists());
}

#[test]
fn explicit_deployment_mode_does_not_read_default_settings() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    env.store
        .execute_batch_for_test("UPDATE settings SET value_json = 'invalid' WHERE key = 'app';")
        .unwrap();
    assert!(env.store.settings().is_err());
    let outcome = deploy_with_mode(&env, "one", true, Some(DeployMode::Copy)).unwrap();
    assert_eq!(outcome.mode, Some(DeployMode::Copy));
    assert!(env.root.join("demo/SKILL.md").is_file());
    deploy_with_mode(&env, "one", false, Some(DeployMode::Copy)).unwrap();
    assert!(!env.root.join("demo").exists());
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
}

#[test]
fn a_mode_conflict_keeps_files_records_and_pending_state_untouched() {
    for (initial, requested) in [
        (DeployMode::Copy, DeployMode::Link),
        (DeployMode::Link, DeployMode::Copy),
    ] {
        let env = env(initial);
        add_skill(&env, "one", "demo");
        deploy(&env, "one", true).unwrap();
        fs::write(env.root.join("demo/keep.txt"), b"mine").unwrap();
        let before = deployment_record(&env, "one").unwrap();
        env.store.execute_batch_for_test(
            "CREATE TRIGGER reject_add BEFORE INSERT ON deployments BEGIN SELECT RAISE(ABORT, 'no add'); END;
             CREATE TRIGGER reject_remove BEFORE DELETE ON deployments BEGIN SELECT RAISE(ABORT, 'no remove'); END;"
        ).unwrap();

        let error = deploy_with_mode(&env, "one", true, Some(requested)).unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert_eq!(error.details.unwrap()["reason"], "mode_conflict");
        assert_eq!(fs::read(env.root.join("demo/keep.txt")).unwrap(), b"mine");
        assert_eq!(deployment_record(&env, "one").unwrap(), before);
        assert!(env.store.pending_deployments().unwrap().is_empty());
        assert_eq!(
            is_link(&fs::symlink_metadata(env.root.join("demo")).unwrap()),
            initial == DeployMode::Link
        );
        let same = deploy_with_mode(&env, "one", true, Some(initial)).unwrap();
        assert!(!same.changed);
        assert_eq!(deployment_record(&env, "one").unwrap(), before);
    }
}
#[test]
fn an_unmanaged_name_blocks_the_switch_without_taking_it_over() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    fs::create_dir_all(env.root.join("demo")).unwrap();
    fs::write(env.root.join("demo/keep.txt"), b"mine").unwrap();
    let targets_before = env.store.deploy_targets().unwrap().len();

    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(error.details.as_ref().unwrap()["reason"], "name_conflict");
    assert!(env.root.join("demo/keep.txt").is_file());
    assert!(deployment_record(&env, "one").is_none());
    assert_eq!(env.store.deploy_targets().unwrap().len(), targets_before);
}

#[test]
fn a_file_in_the_way_blocks_the_switch() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    fs::create_dir_all(&env.root).unwrap();
    fs::write(env.root.join("demo"), b"not a directory").unwrap();
    let targets_before = env.store.deploy_targets().unwrap().len();

    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(error.details.as_ref().unwrap()["reason"], "file_conflict");
    assert_eq!(fs::read(env.root.join("demo")).unwrap(), b"not a directory");
    assert_eq!(env.store.deploy_targets().unwrap().len(), targets_before);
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
    assert!(env.store.pending_deployments().unwrap().is_empty());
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
}

#[test]
fn an_unclear_marker_pauses_the_agent_and_blocks_writes() {
    let env = env(DeployMode::Link);
    add_skill(&env, "one", "demo");
    let target = env
        .store
        .ensure_target(&env.root, DeployScope::Global, None)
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
            backup_path: None,
            recovery_failed: false,
            created_at: 1,
        })
        .unwrap();

    let inspection = service::inspect_pending(&env.store, &env.repo, &env.root).unwrap();
    assert!(inspection.paused);
    let error = deploy(&env, "one", true).unwrap_err();
    assert_eq!(
        error.details.as_ref().unwrap()["reason"],
        "deployment_paused"
    );
}

#[test]
fn pending_inspection_is_limited_to_the_current_project_directory() {
    let (env, skill, project) = deployed_project(DeployMode::Copy);
    let root = Path::new(&project).join(".test-agent/skills");
    let target = env.store.target_for_root(&root).unwrap().unwrap();
    env.store
        .insert_pending(&PendingDeployment {
            id: "project-pending".to_owned(),
            operation: PendingOperation::Add,
            agent_key: env.agent.clone(),
            target_id: target.id,
            skill_id: skill.id.clone(),
            dir_name: "demo".to_owned(),
            mode: DeployMode::Copy,
            final_path: paths::display(&root.join("demo")),
            backup_path: None,
            recovery_failed: true,
            created_at: 1,
        })
        .unwrap();

    assert!(
        service::inspect_pending(&env.store, &env.repo, &root)
            .unwrap()
            .paused
    );
    assert!(
        !service::inspect_pending(&env.store, &env.repo, &env.root)
            .unwrap()
            .paused
    );
    let other_project = env._temp.path().join("other-project");
    fs::create_dir_all(&other_project).unwrap();
    let other_root = other_project.join(".test-agent/skills");
    assert!(
        !service::inspect_pending(&env.store, &env.repo, &other_root)
            .unwrap()
            .paused
    );
    deploy_project(&env, &skill.id, true, &paths::display(&other_project)).unwrap();
    deploy(&env, &skill.id, true).unwrap();
    assert!(
        service::inspect_pending(&env.store, &env.repo, &root)
            .unwrap()
            .paused
    );
    assert!(
        !service::inspect_pending(&env.store, &env.repo, &other_root)
            .unwrap()
            .paused
    );
    assert!(
        !service::inspect_pending(&env.store, &env.repo, &env.root)
            .unwrap()
            .paused
    );
}

#[test]
fn a_leftover_copy_pauses_the_target_without_changing_anything() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    let target = env
        .store
        .ensure_target(&env.root, DeployScope::Global, None)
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
            backup_path: None,
            recovery_failed: false,
            created_at: 1,
        })
        .unwrap();

    let inspection = service::inspect_pending(&env.store, &env.repo, &env.root).unwrap();
    assert!(inspection.paused);
    assert_eq!(inspection.notes.len(), 1);
    assert!(deployed.join("SKILL.md").is_file());
    assert_eq!(env.store.pending_deployments().unwrap().len(), 1);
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
            backup_path: Some(paths::display(&backup)),
            recovery_failed: false,
            created_at: 1,
        })
        .unwrap();

    let inspection = service::inspect_pending(&env.store, &env.repo, &env.root).unwrap();
    assert!(inspection.paused);
    assert!(inspection.notes[0].contains(&paths::display(&backup)));
    assert!(backup.join("SKILL.md").is_file());
}

#[test]
fn a_live_in_process_copy_marker_does_not_pause_other_deployments() {
    use super::common::track_live_pending;

    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    add_skill(&env, "two", "other");
    let target = env
        .store
        .ensure_target(&env.root, DeployScope::Global, None)
        .unwrap();
    fs::create_dir_all(&env.root).unwrap();
    // Mid-publish state: the final directory exists, but commit_deployment_add has not run yet.
    let deployed = env.root.join("demo");
    fs::create_dir_all(&deployed).unwrap();
    fs::write(deployed.join("SKILL.md"), b"in-flight").unwrap();
    env.store
        .insert_pending(&PendingDeployment {
            id: "pending-live".to_owned(),
            operation: PendingOperation::Add,
            agent_key: env.agent.clone(),
            target_id: target.id.clone(),
            skill_id: "one".to_owned(),
            dir_name: "demo".to_owned(),
            mode: DeployMode::Copy,
            final_path: paths::display(&deployed),
            backup_path: None,
            recovery_failed: false,
            created_at: 1,
        })
        .unwrap();

    // Untracked, this state looks like an interrupted leftover and pauses the Agent.
    assert!(
        service::inspect_pending(&env.store, &env.repo, &env.root)
            .unwrap()
            .paused
    );

    let guard = track_live_pending("pending-live");
    let live_inspection = service::inspect_pending(&env.store, &env.repo, &env.root).unwrap();
    assert!(!live_inspection.paused);
    assert!(live_inspection.notes.is_empty());

    // A symlink deployment for a different Skill on the same target proceeds.
    let outcome = deploy_with_mode(&env, "two", true, Some(DeployMode::Link)).unwrap();
    assert!(outcome.changed);
    assert!(env.root.join("other").exists());

    drop(guard);
    // Once the worker guard is gone and the row remains, leftover handling applies again.
    assert!(
        service::inspect_pending(&env.store, &env.repo, &env.root)
            .unwrap()
            .paused
    );
    env.store.delete_pending("pending-live").unwrap();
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
    assert!(env.store.pending_deployments().unwrap().is_empty());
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
    let pending = env.store.pending_deployments().unwrap();
    assert_eq!(pending.len(), 1);
    assert!(pending[0].recovery_failed);

    let inspection = service::inspect_pending(&env.store, &env.repo, &env.root).unwrap();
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
    assert!(env.store.pending_deployments().unwrap().is_empty());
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

    let deleted =
        crate::core::library::manage::delete_skill(&env.repo, &env.store, "one", false, &context)
            .unwrap();

    assert_eq!(deleted.id, "one");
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

    let deleted =
        crate::core::library::manage::delete_skill(&env.repo, &env.store, "one", false, &context)
            .unwrap();

    assert_eq!(deleted.id, "one");
    assert!(fs::symlink_metadata(env.root.join("demo")).is_err());
    assert!(deployment_record(&env, "one").is_none());
    assert!(!env.repo.skill_path("demo").unwrap().exists());
}

#[test]
fn a_changed_copy_refuses_deleting_its_skill() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    deploy_global_for(&env, "codex", "one", true, None).unwrap();
    let records = env.store.deployment_records_for_skill("one").unwrap();
    assert_eq!(records.len(), 2);
    let last = records.last().unwrap();
    let changed_copy = Path::new(&last.target_root).join(&last.dir_name);
    fs::write(
        changed_copy.join("SKILL.md"),
        "---\nname: demo\ndescription: Demo\n---\nedited\n",
    )
    .unwrap();
    let context = operations::test_context(false);

    let error =
        crate::core::library::manage::delete_skill(&env.repo, &env.store, "one", false, &context)
            .unwrap_err();

    assert_eq!(error.details.as_ref().unwrap()["reason"], "copy_modified");
    assert_eq!(
        env.store.deployment_records_for_skill("one").unwrap(),
        records
    );
    for record in &records {
        assert!(
            Path::new(&record.target_root)
                .join(&record.dir_name)
                .join("SKILL.md")
                .is_file()
        );
    }
    assert!(
        fs::read_to_string(changed_copy.join("SKILL.md"))
            .unwrap()
            .contains("edited")
    );
    assert!(env.store.pending_deployments().unwrap().is_empty());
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

    let deleted =
        crate::core::library::manage::delete_skill(&env.repo, &env.store, "one", false, &context)
            .unwrap();

    assert_eq!(deleted.id, "one");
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
    assert!(env.store.pending_deployments().unwrap().is_empty());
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
    assert!(env.store.pending_deployments().unwrap().is_empty());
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
    assert!(env.store.pending_deployments().unwrap().is_empty());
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

    refresh::ensure_copies_unmodified(&env.store, "one").unwrap();
    let context = operations::test_context(false);
    let failures = refresh::refresh_copies(&env.store, &env.repo, &skill, &context).unwrap();
    assert!(failures.is_empty());
    assert_eq!(
        fs::read(env.root.join("demo/SKILL.md")).unwrap(),
        b"new body\n"
    );
    let after = deployment_record(&env, "one").unwrap().deployed_hash;
    assert!(before.is_some());
    assert_ne!(before, after);

    // A second pass finds nothing to do.
    let failures = refresh::refresh_copies(&env.store, &env.repo, &skill, &context).unwrap();
    assert!(failures.is_empty());
}

#[test]
fn an_update_refuses_while_a_deployed_copy_was_changed() {
    let env = env(DeployMode::Copy);
    add_skill(&env, "one", "demo");
    deploy(&env, "one", true).unwrap();
    fs::write(env.root.join("demo/SKILL.md"), b"mine\n").unwrap();

    let error = refresh::ensure_copies_unmodified(&env.store, "one").unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(error.details.as_ref().unwrap()["reason"], "copy_modified");
}

#[test]
fn deployment_summary_counts_codex_once_across_three_locations() {
    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    deploy_global_for(&env, "codex", &skill.id, true, None).unwrap();
    let first = env._temp.path().join("first");
    let second = env._temp.path().join("second");
    fs::create_dir_all(&first).unwrap();
    fs::create_dir_all(&second).unwrap();
    let first_root = paths::display(&first);
    let second_root = paths::display(&second);
    deploy_project_for(&env, "codex", &skill.id, true, &first_root).unwrap();
    deploy_project_for(&env, "codex", &skill.id, true, &second_root).unwrap();
    assert_deployment_summary(&env, &skill.id, &["codex"], 3);

    deploy_project_for(&env, "codex", &skill.id, false, &first_root).unwrap();
    assert_deployment_summary(&env, &skill.id, &["codex"], 2);
    assert!(!first.join(".codex/skills/demo").exists());
    deploy_global_for(&env, "codex", &skill.id, false, None).unwrap();
    assert_deployment_summary(&env, &skill.id, &["codex"], 1);
    assert!(second.join(".codex/skills/demo/SKILL.md").is_file());
    deploy_project_for(&env, "codex", &skill.id, false, &second_root).unwrap();
    assert_deployment_summary(&env, &skill.id, &[], 0);
    assert!(!second.join(".codex/skills/demo").exists());
}

#[test]
fn deployment_summary_includes_three_members_of_one_location() {
    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    deploy(&env, &skill.id, true).unwrap();
    for key in ["z_agent", "a_agent"] {
        env.store
            .insert_agent(&AgentRecord {
                key: key.to_owned(),
                display_name: "Shared Agent".to_owned(),
                global_skills_path: paths::display(&env.root),
                project_skills_path: None,
            })
            .unwrap();
    }
    assert_deployment_summary(&env, &skill.id, &["a_agent", "test_agent", "z_agent"], 1);
    assert!(env.root.join("demo/SKILL.md").is_file());
    deploy_global_for(&env, "a_agent", &skill.id, false, None).unwrap();
    assert_deployment_summary(&env, &skill.id, &[], 0);
    assert!(!env.root.join("demo").exists());
}

fn assert_deployment_summary(env: &Env, skill_id: &str, agents: &[&str], locations: usize) {
    assert_eq!(
        env.store.deployment_summary().unwrap(),
        agents
            .iter()
            .map(|key| (skill_id.to_owned(), (*key).to_owned()))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        env.store
            .deployment_records_for_skill(skill_id)
            .unwrap()
            .len(),
        locations
    );
}

#[test]
fn trae_variants_share_the_project_target() {
    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    let project = env._temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let project_root = paths::display(&project);
    deploy_project_for(&env, "trae", &skill.id, true, &project_root).unwrap();
    let target = env
        .store
        .project_targets_for_agent("trae_cn")
        .unwrap()
        .remove(0);
    assert_eq!(
        env.store.target_agents(&target.id).unwrap(),
        ["trae", "trae_cn"]
    );
    deploy_global_for(&env, "trae", &skill.id, true, None).unwrap();
    deploy_global_for(&env, "trae_cn", &skill.id, true, None).unwrap();
    assert_deployment_summary(&env, &skill.id, &["trae", "trae_cn"], 3);
    deploy_global_for(&env, "trae", &skill.id, false, None).unwrap();
    assert_deployment_summary(&env, &skill.id, &["trae", "trae_cn"], 2);
    assert!(
        deploy_project_for(&env, "trae_cn", &skill.id, false, &project_root)
            .unwrap()
            .changed
    );
    assert!(
        env.store
            .deployment_record(&target.id, &skill.id)
            .unwrap()
            .is_none()
    );
    assert!(!project.join(".trae/skills/demo").exists());
    assert_deployment_summary(&env, &skill.id, &["trae_cn"], 1);
    assert!(env.home.join(".trae-cn/skills/demo/SKILL.md").is_file());
    deploy_global_for(&env, "trae_cn", &skill.id, false, None).unwrap();
    assert_deployment_summary(&env, &skill.id, &[], 0);
}

#[test]
fn shared_target_keeps_pending_protection_when_its_original_member_is_deleted() {
    use crate::core::presets::service::{self as presets, PresetDeploymentRequest};

    let env = env(DeployMode::Copy);
    let skill = add_skill(&env, "one", "demo");
    deploy(&env, &skill.id, true).unwrap();
    let target = env.store.target_for_root(&env.root).unwrap().unwrap();
    let other = agent_config::create(
        &env.store,
        &env.repo,
        &env.home,
        agent_config::AgentDraft {
            display_name: "Other".to_owned(),
            global_skills_path: paths::display(&env.root),
            project_skills_path: None,
        },
    )
    .unwrap();
    env.store
        .insert_pending(&PendingDeployment {
            id: "shared-pending".to_owned(),
            operation: PendingOperation::Add,
            agent_key: env.agent.clone(),
            target_id: target.id.clone(),
            skill_id: skill.id.clone(),
            dir_name: "demo".to_owned(),
            mode: DeployMode::Copy,
            final_path: paths::display(&env.root.join("demo")),
            backup_path: None,
            recovery_failed: true,
            created_at: 1,
        })
        .unwrap();
    agent_config::delete(&env.store, &env.repo, &env.agent).unwrap();
    assert_eq!(env.store.pending_deployments().unwrap().len(), 1);
    assert!(
        service::inspect_pending(&env.store, &env.repo, &env.root)
            .unwrap()
            .paused
    );
    for enabled in [true, false] {
        let error = service::set(
            &env.store,
            &env.repo,
            &env.home,
            service::DeploymentRequest {
                agent_key: &other.key,
                skill_id: &skill.id,
                enabled,
                mode: DeployMode::Link,
                scope: service::DeploymentScope::Global,
            },
            &operations::test_context(false),
        )
        .unwrap_err();
        assert_eq!(
            error.details.as_ref().unwrap()["reason"],
            "deployment_paused"
        );
    }
    let preset = presets::create_preset(&env.store, "Blocked").unwrap();
    env.store.add_preset_skill(&preset.id, &skill.id).unwrap();
    let error = presets::set_preset_enabled(
        &env.store,
        &env.repo,
        &env.home,
        PresetDeploymentRequest {
            agent_key: &other.key,
            preset_id: &preset.id,
            scope: service::DeploymentScope::Global,
            enabled: true,
        },
        &operations::test_context(false),
    )
    .unwrap_err();
    assert_eq!(
        error.details.as_ref().unwrap()["reason"],
        "deployment_paused"
    );
    assert!(env.store.preset_targets(&preset.id).unwrap().is_empty());
    assert_eq!(
        env.store
            .deployment_record(&target.id, &skill.id)
            .unwrap()
            .unwrap()
            .mode,
        DeployMode::Copy
    );
    assert!(env.root.join("demo/SKILL.md").is_file());
}
