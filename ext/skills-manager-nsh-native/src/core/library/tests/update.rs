use super::common::*;
use crate::core::error::Result;
use crate::core::library::common::progress;
use crate::core::library::update::{UpdateCommit, commit_update, validate_update};
use crate::core::operations::{OperationContext, test_context};

fn read_skill_md(repo: &CentralRepo, relative: &str) -> String {
    fs::read_to_string(skill_path(repo, relative).join("SKILL.md")).unwrap()
}

fn apply_download(
    repo: &CentralRepo,
    store: &Store,
    id: &str,
    policy: UpdateConflictPolicy,
    make: impl FnOnce() -> DownloadedSkill,
    context: &OperationContext,
) -> Result<InstalledSkill> {
    let root_relpath = stored(store, id).root_relpath;
    let downloaded = make();
    commit_update(
        repo,
        store,
        &downloaded,
        UpdateCommit {
            skill_id: id.to_string(),
            expected_root_relpath: root_relpath,
            policy,
            progress: progress("installing", false),
        },
        context,
    )
}

#[test]
fn validate_update_returns_the_canonical_remote_source() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let context = test_context(false);

    let prepared =
        validate_update(&repo, &store, "one", UpdateConflictPolicy::Reject, &context).unwrap();

    assert_eq!(prepared.skill.id, "one");
    assert_eq!(
        prepared.source.source_type,
        source("owner/repo").source_type
    );
    assert!(prepared.source.url.is_some());
}

#[test]
fn apply_update_replaces_files_and_advances_the_revision() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let context = test_context(false);

    let updated = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "updated"),
        &context,
    )
    .unwrap();

    assert_eq!(updated.id, "one");
    assert_eq!(updated.display_name, "demo");
    assert_eq!(updated.root_relpath, "demo");
    assert_eq!(updated.installed_revision, Some("a".repeat(40)));
    assert_eq!(updated.remote_revision, Some("a".repeat(40)));
    assert_eq!(updated.local_state, LocalState::Clean);
    assert_eq!(updated.update_state, UpdateState::UpToDate);
    assert!(updated.baseline_hash.is_some());
    assert!(read_skill_md(&repo, "demo").contains("updated"));
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn apply_update_without_content_changes_keeps_the_local_copy() {
    let (_temp, repo, store) = setup();
    let before = add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let context = test_context(false);

    let updated = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "content"),
        &context,
    )
    .unwrap();

    assert_eq!(updated.installed_revision, Some("a".repeat(40)));
    assert_eq!(updated.baseline_hash, before.baseline_hash);
    assert_eq!(updated.current_hash, before.current_hash);
    assert_eq!(updated.update_state, UpdateState::UpToDate);
    assert!(read_skill_md(&repo, "demo").contains("content"));
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn validate_update_rejects_local_changes_until_they_are_overwritten() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    fs::write(
        skill_path(&repo, "demo").join("SKILL.md"),
        "---\nname: demo\ndescription: Demo skill\n---\nedited",
    )
    .unwrap();
    let context = test_context(false);

    let error =
        validate_update(&repo, &store, "one", UpdateConflictPolicy::Reject, &context).unwrap_err();

    assert_eq!(error.code, ErrorCode::LocalModified);
    assert!(error.details.is_some());
    assert!(read_skill_md(&repo, "demo").contains("edited"));
    assert_eq!(stored(&store, "one").local_state, LocalState::Modified);
    assert_eq!(
        stored(&store, "one").installed_revision,
        Some("b".repeat(40))
    );

    let prepared = validate_update(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Overwrite,
        &context,
    )
    .unwrap();
    assert_eq!(prepared.skill.id, "one");

    let updated = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Overwrite,
        || downloaded(&repo, "demo", "updated"),
        &context,
    )
    .unwrap();

    assert!(read_skill_md(&repo, "demo").contains("updated"));
    assert_eq!(updated.local_state, LocalState::Clean);
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn apply_update_rechecks_local_changes_before_committing() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let path = skill_path(&repo, "demo");
    let context = test_context(false);
    validate_update(&repo, &store, "one", UpdateConflictPolicy::Reject, &context).unwrap();

    let error = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || {
            fs::write(
                path.join("SKILL.md"),
                "---\nname: demo\ndescription: Demo skill\n---\nedited during download",
            )
            .unwrap();
            downloaded(&repo, "demo", "updated")
        },
        &context,
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::LocalModified);
    assert!(read_skill_md(&repo, "demo").contains("edited during download"));
    assert_eq!(
        stored(&store, "one").installed_revision,
        Some("b".repeat(40))
    );
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn apply_update_refuses_a_skill_renamed_during_download() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let context = test_context(false);
    let prepared =
        validate_update(&repo, &store, "one", UpdateConflictPolicy::Reject, &context).unwrap();
    let downloaded = downloaded(&repo, "demo", "updated");

    crate::core::library::manage::rename_skill(&repo, &store, "one", "renamed", &context).unwrap();
    let error = commit_update(
        &repo,
        &store,
        &downloaded,
        UpdateCommit {
            skill_id: "one".to_string(),
            expected_root_relpath: prepared.skill.root_relpath,
            policy: UpdateConflictPolicy::Reject,
            progress: progress("installing", false),
        },
        &context,
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::Conflict);
    assert!(read_skill_md(&repo, "renamed").contains("content"));
    drop(downloaded);
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn apply_update_restores_the_previous_files_when_the_database_update_fails() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let connection = rusqlite::Connection::open(repo.database_path()).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER reject_update BEFORE UPDATE ON skills
             BEGIN SELECT RAISE(ABORT, 'forced update failure'); END;",
        )
        .unwrap();
    drop(connection);
    let context = test_context(false);

    let error = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "updated"),
        &context,
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::Database);
    assert!(read_skill_md(&repo, "demo").contains("content"));
    assert_eq!(
        stored(&store, "one").installed_revision,
        Some("b".repeat(40))
    );
    assert_eq!(stored(&store, "one").local_state, LocalState::Clean);
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn apply_update_restores_missing_local_files() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    fs::remove_dir_all(skill_path(&repo, "demo")).unwrap();
    let context = test_context(false);

    let updated = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "updated"),
        &context,
    )
    .unwrap();

    assert!(read_skill_md(&repo, "demo").contains("updated"));
    assert_eq!(updated.local_state, LocalState::Clean);
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn validate_update_is_cancelled_before_downloading() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let context = test_context(true);

    let error =
        validate_update(&repo, &store, "one", UpdateConflictPolicy::Reject, &context).unwrap_err();

    assert_eq!(error.code, ErrorCode::Cancelled);
    assert!(read_skill_md(&repo, "demo").contains("content"));
    assert_eq!(
        stored(&store, "one").installed_revision,
        Some("b".repeat(40))
    );
}

#[test]
fn updating_a_deployed_skill_refreshes_its_copy() {
    let (temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let mut settings = store.settings().unwrap();
    settings.deploy_mode = crate::core::model::DeployMode::Copy;
    store.save_settings(&settings).unwrap();
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let agent_root = temp.path().join("agent-skills");
    store
        .execute_batch_for_test(&format!(
            "INSERT INTO agents (key, display_name, global_skills_path, project_skills_path, updated_at)
             VALUES ('test_agent', 'Test Agent', '{}', NULL, 1)",
            crate::core::agents::paths::display(&agent_root).replace('\'', "''")
        ))
        .unwrap();
    let context = test_context(false);
    crate::core::deploy::service::set(
        &store,
        &repo,
        &home,
        crate::core::deploy::service::DeploymentRequest {
            agent_key: "test_agent",
            skill_id: "one",
            enabled: true,
            mode: None,
            scope: crate::core::deploy::service::DeploymentScope::Global,
        },
        &context,
    )
    .unwrap();
    let copy = agent_root.join("demo");
    assert!(
        fs::read_to_string(copy.join("SKILL.md"))
            .unwrap()
            .contains("content")
    );

    apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "updated"),
        &context,
    )
    .unwrap();

    assert!(
        fs::read_to_string(copy.join("SKILL.md"))
            .unwrap()
            .contains("updated")
    );
    let target = store
        .deploy_targets()
        .unwrap()
        .into_iter()
        .find(|target| {
            crate::core::agents::paths::same_path(
                std::path::Path::new(&target.root_path),
                &agent_root,
            )
        })
        .unwrap();
    let record = store.deployment_record(&target.id, "one").unwrap().unwrap();
    assert_eq!(
        record.deployed_hash.as_deref(),
        Some(
            crate::core::deploy::baseline::compute(&copy)
                .unwrap()
                .as_str()
        )
    );

    // The library commit can succeed while refreshing its copy fails. Retrying
    // the same content must still repair that copy.
    fs::write(
        repo.skill_path("demo").unwrap().join("SKILL.md"),
        "---\nname: demo\ndescription: Demo\n---\ncommitted\n",
    )
    .unwrap();
    let committed_hash =
        crate::core::content_identity::content_hash(&repo.skill_path("demo").unwrap()).unwrap();
    store
        .update_skill_after_update("one", None, None, &committed_hash, 2, None)
        .unwrap();
    assert!(
        fs::read_to_string(copy.join("SKILL.md"))
            .unwrap()
            .contains("updated")
    );

    apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "committed"),
        &context,
    )
    .unwrap();
    assert!(
        fs::read_to_string(copy.join("SKILL.md"))
            .unwrap()
            .contains("committed")
    );
}
