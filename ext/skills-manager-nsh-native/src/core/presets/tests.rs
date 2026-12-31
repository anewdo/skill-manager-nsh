use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use super::common::{PresetDeploymentOutcome, PresetSyncOutcome};
use super::service;
use crate::core::agents::paths;
use crate::core::central_repo::CentralRepo;
use crate::core::content_identity::content_hash;
use crate::core::deploy::service::{self as deploy_service, DeploymentRequest, DeploymentScope};
use crate::core::error::{ErrorCode, Result};
use crate::core::model::{
    AgentRecord, DeployMode, DeployScope, InstalledSkill, LocalState, UpdateState,
};
use crate::core::operations;
use crate::core::presets::service::PresetDeploymentRequest;
use crate::core::store::Store;
use crate::core::test_support::TempDir;

struct Env {
    repo: CentralRepo,
    store: Arc<Store>,
    home: PathBuf,
    agent: String,
    root: PathBuf,
    _temp: TempDir,
}

fn env() -> Env {
    let temp = TempDir::new();
    let repo = CentralRepo::new(temp.path().join("data"));
    repo.ensure().unwrap();
    let store = Arc::new(Store::open_with_home(&repo, &temp.path().join("home")).unwrap());
    let mut settings = store.settings().unwrap();
    settings.deploy_mode = DeployMode::Link;
    store.save_settings(&settings).unwrap();

    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let root = temp.path().join("agent-skills");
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

fn deployed(env: &Env, skill_id: &str) -> bool {
    env.store
        .global_target_for_agent(&env.agent)
        .unwrap()
        .and_then(|target| env.store.deployment_record(&target.id, skill_id).unwrap())
        .is_some()
}

fn enable(env: &Env, preset_id: &str, enabled: bool) -> PresetDeploymentOutcome {
    service::set_preset_enabled(
        &env.store,
        &env.repo,
        &env.home,
        PresetDeploymentRequest {
            agent_key: &env.agent,
            preset_id,
            scope: DeploymentScope::Global,
            enabled,
        },
        &operations::test_context(false),
    )
    .unwrap()
}

fn set_member(env: &Env, preset_id: &str, skill_id: &str, included: bool) -> PresetSyncOutcome {
    service::set_preset_membership(
        &env.store,
        &env.repo,
        preset_id,
        skill_id,
        included,
        &operations::test_context(false),
    )
    .unwrap()
}

fn set_skill(env: &Env, skill_id: &str, enabled: bool) -> Result<()> {
    deploy_service::set(
        &env.store,
        &env.repo,
        &env.home,
        DeploymentRequest {
            agent_key: &env.agent,
            skill_id,
            enabled,
            mode: env.store.settings().unwrap().deploy_mode,
            scope: DeploymentScope::Global,
        },
        &operations::test_context(false),
    )
    .map(|_| ())
}

#[test]
fn preset_names_are_trimmed_and_unique() {
    let env = env();
    let created = service::create_preset(&env.store, "  Common  ").unwrap();
    assert_eq!(created.name, "Common");

    let error = service::create_preset(&env.store, "common").unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(
        error
            .details
            .as_ref()
            .and_then(|details| details.get("reason"))
            .and_then(|reason| reason.as_str()),
        Some("preset_name_taken")
    );
}

#[test]
fn enabling_and_disabling_a_preset_deploys_and_retracts_its_members() {
    let env = env();
    add_skill(&env, "one", "one");
    add_skill(&env, "two", "two");
    let preset = service::create_preset(&env.store, "Daily").unwrap();
    set_member(&env, &preset.id, "one", true);
    set_member(&env, &preset.id, "two", true);
    assert!(!deployed(&env, "one"));
    assert!(!deployed(&env, "two"));

    let enabled = enable(&env, &preset.id, true);
    assert_eq!(enabled.changed, 2);
    assert_eq!(enabled.skipped, 0);
    assert!(enabled.failures.is_empty());
    assert!(deployed(&env, "one"));
    assert!(deployed(&env, "two"));
    assert!(env.root.join("one").exists());
    assert!(env.root.join("two").exists());

    let view = service::list_presets(&env.store).unwrap().remove(0);
    assert_eq!(view.enabled_targets.len(), 1);
    assert_eq!(view.enabled_targets[0].scope, DeployScope::Global);
    assert_eq!(view.enabled_targets[0].agent_keys, vec![env.agent.clone()]);

    let again = enable(&env, &preset.id, true);
    assert_eq!(again.changed, 0);
    assert_eq!(again.skipped, 2);

    env.store
        .execute_batch_for_test("UPDATE settings SET value_json = 'invalid' WHERE key = 'app';")
        .unwrap();
    assert!(env.store.settings().is_err());
    let disabled = enable(&env, &preset.id, false);
    assert_eq!(disabled.changed, 2);
    assert!(!deployed(&env, "one"));
    assert!(!deployed(&env, "two"));
    assert!(!env.root.join("one").exists());
    assert!(!env.root.join("two").exists());
}

#[test]
fn preset_toggles_skip_members_already_in_the_requested_state() {
    let env = env();
    add_skill(&env, "one", "one");
    add_skill(&env, "two", "two");
    let preset = service::create_preset(&env.store, "Daily").unwrap();
    set_member(&env, &preset.id, "one", true);
    set_member(&env, &preset.id, "two", true);
    set_skill(&env, "one", true).unwrap();

    let enabled = enable(&env, &preset.id, true);
    assert_eq!(enabled.changed, 1);
    assert_eq!(enabled.skipped, 1);
    assert!(deployed(&env, "one"));
    assert!(deployed(&env, "two"));

    set_skill(&env, "two", false).unwrap();
    let disabled = enable(&env, &preset.id, false);
    assert_eq!(disabled.changed, 1);
    assert_eq!(disabled.skipped, 1);
    assert!(!deployed(&env, "one"));
    assert!(!deployed(&env, "two"));
}

#[test]
fn enabling_a_preset_keeps_an_existing_copy_despite_the_link_default() {
    let env = env();
    add_skill(&env, "one", "one");
    let preset = service::create_preset(&env.store, "Daily").unwrap();
    set_member(&env, &preset.id, "one", true);
    deploy_service::set(
        &env.store,
        &env.repo,
        &env.home,
        DeploymentRequest {
            agent_key: &env.agent,
            skill_id: "one",
            enabled: true,
            mode: DeployMode::Copy,
            scope: DeploymentScope::Global,
        },
        &operations::test_context(false),
    )
    .unwrap();
    fs::write(env.root.join("one/keep.txt"), b"mine").unwrap();

    let outcome = enable(&env, &preset.id, true);
    assert_eq!(outcome.changed, 0);
    assert_eq!(outcome.skipped, 1);
    assert!(outcome.failures.is_empty());
    assert_eq!(fs::read(env.root.join("one/keep.txt")).unwrap(), b"mine");
    let target = env
        .store
        .global_target_for_agent(&env.agent)
        .unwrap()
        .unwrap();
    assert_eq!(
        env.store
            .deployment_record(&target.id, "one")
            .unwrap()
            .unwrap()
            .mode,
        DeployMode::Copy
    );
}

#[test]
fn membership_changes_sync_enabled_targets_and_keep_partial_results() {
    let env = env();
    add_skill(&env, "one", "one");
    add_skill(&env, "two", "two");
    let preset = service::create_preset(&env.store, "Daily").unwrap();
    set_member(&env, &preset.id, "one", true);
    enable(&env, &preset.id, true);

    fs::create_dir_all(env.root.join("two")).unwrap();
    fs::write(env.root.join("two").join("notes.txt"), "mine").unwrap();

    let added = set_member(&env, &preset.id, "two", true);
    assert!(added.member_changed);
    assert_eq!(added.changed, 0);
    assert_eq!(added.failures.len(), 1);
    assert_eq!(added.failures[0].skill_id, "two");
    assert!(deployed(&env, "one"));
    assert!(!deployed(&env, "two"));
    assert_eq!(
        service::list_presets(&env.store).unwrap()[0].skill_ids,
        ["one", "two"]
    );

    let removed = set_member(&env, &preset.id, "one", false);
    assert_eq!(removed.changed, 1);
    assert!(!deployed(&env, "one"));
    assert!(!env.root.join("one").exists());
}

#[test]
fn deleting_a_preset_keeps_deployments_as_they_are() {
    let env = env();
    add_skill(&env, "one", "one");
    add_skill(&env, "two", "two");
    let preset = service::create_preset(&env.store, "Daily").unwrap();
    set_member(&env, &preset.id, "one", true);
    set_member(&env, &preset.id, "two", true);
    enable(&env, &preset.id, true);
    set_skill(&env, "two", false).unwrap();

    service::delete_preset(&env.store, &preset.id).unwrap();

    assert!(deployed(&env, "one"));
    assert!(!deployed(&env, "two"));
    assert!(service::list_presets(&env.store).unwrap().is_empty());
    assert!(env.store.preset_targets(&preset.id).unwrap().is_empty());
}

#[test]
fn preset_supports_project_scope_and_disabling_clears_records_when_folder_is_gone() {
    let env = env();
    let agent = "project_agent".to_owned();
    let global = env.home.join(".test-agent").join("skills");
    env.store
        .insert_agent(&AgentRecord {
            key: agent.clone(),
            display_name: "Project Agent".to_owned(),
            global_skills_path: paths::display(&global),
            project_skills_path: None,
        })
        .unwrap();
    let project = env._temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let project_root = paths::display(&project);
    add_skill(&env, "one", "one");
    let preset = service::create_preset(&env.store, "Project").unwrap();
    set_member(&env, &preset.id, "one", true);

    let context = operations::test_context(false);
    let enabled = service::set_preset_enabled(
        &env.store,
        &env.repo,
        &env.home,
        PresetDeploymentRequest {
            agent_key: &agent,
            preset_id: &preset.id,
            scope: DeploymentScope::Project {
                project_root: project_root.clone(),
            },
            enabled: true,
        },
        &context,
    )
    .unwrap();
    assert_eq!(enabled.changed, 1);
    let targets = env.store.project_targets_for_agent(&agent).unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(
        targets[0].project_root.as_deref(),
        Some(project_root.as_str())
    );
    let deployed = project.join(".test-agent").join("skills").join("one");
    assert!(fs::symlink_metadata(&deployed).is_ok());
    assert!(!env.store.preset_targets(&preset.id).unwrap().is_empty());

    fs::remove_dir_all(&project).unwrap();
    let disabled = service::set_preset_enabled(
        &env.store,
        &env.repo,
        &env.home,
        PresetDeploymentRequest {
            agent_key: &agent,
            preset_id: &preset.id,
            scope: DeploymentScope::Project {
                project_root: project_root.clone(),
            },
            enabled: false,
        },
        &context,
    )
    .unwrap();
    assert_eq!(disabled.changed, 1);
    assert!(
        env.store
            .deployment_records_for_target(&targets[0].id)
            .unwrap()
            .is_empty()
    );
    assert!(env.store.preset_targets(&preset.id).unwrap().is_empty());
}

#[test]
fn trae_project_presets_check_all_global_roots_before_writing_and_share_normal_projects() {
    let env = env();
    let mut settings = env.store.settings().unwrap();
    settings.deploy_mode = DeployMode::Copy;
    settings.hidden_agents = vec!["trae".to_owned()];
    env.store.save_settings(&settings).unwrap();
    add_skill(&env, "one", "one");
    add_skill(&env, "two", "two");
    let preset = service::create_preset(&env.store, "Project").unwrap();
    set_member(&env, &preset.id, "one", true);
    set_member(&env, &preset.id, "two", true);
    let toggle = |agent_key, project_root, enabled| {
        service::set_preset_enabled(
            &env.store,
            &env.repo,
            &env.home,
            PresetDeploymentRequest {
                agent_key,
                preset_id: &preset.id,
                scope: DeploymentScope::Project { project_root },
                enabled,
            },
            &operations::test_context(false),
        )
    };
    for agent in ["trae_cn", "trae"] {
        let before = env.store.deploy_targets().unwrap();
        let error = toggle(agent, paths::display(&env.home), true).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidPath);
        assert_eq!(error.details.as_ref().unwrap()["reason"], "overlaps_global");
        assert_eq!(env.store.deploy_targets().unwrap(), before);
        assert!(env.store.preset_targets(&preset.id).unwrap().is_empty());
        assert!(!env.home.join(".trae/skills").exists());
    }
    let project = env._temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    for (first, second) in [("trae_cn", "trae"), ("trae", "trae_cn")] {
        let enabled = toggle(first, paths::display(&project), true).unwrap();
        assert_eq!(enabled.changed, 2);
        let same = toggle(second, paths::display(&project), true).unwrap();
        assert_eq!(same.changed, 0);
        assert_eq!(same.skipped, 2);
        assert_eq!(env.store.preset_targets(&preset.id).unwrap().len(), 1);
        assert!(project.join(".trae/skills/one/SKILL.md").is_file());
        assert!(project.join(".trae/skills/two/SKILL.md").is_file());
        assert_eq!(
            toggle(second, paths::display(&project), false)
                .unwrap()
                .changed,
            2
        );
        assert!(env.store.preset_targets(&preset.id).unwrap().is_empty());
    }
}

#[test]
fn a_shared_target_shows_the_preset_enabled_for_both_agents() {
    let env = env();
    add_skill(&env, "one", "one");
    env.store
        .insert_agent(&AgentRecord {
            key: "second".to_owned(),
            display_name: "Second".to_owned(),
            global_skills_path: paths::display(&env.root),
            project_skills_path: None,
        })
        .unwrap();
    let preset = service::create_preset(&env.store, "Daily").unwrap();
    set_member(&env, &preset.id, "one", true);
    enable(&env, &preset.id, true);

    let view = service::list_presets(&env.store).unwrap().remove(0);
    assert_eq!(view.enabled_targets.len(), 1);
    let agent_keys = &view.enabled_targets[0].agent_keys;
    assert_eq!(agent_keys.len(), 2);
    assert!(agent_keys.contains(&env.agent));
    assert!(agent_keys.contains(&"second".to_owned()));
}
