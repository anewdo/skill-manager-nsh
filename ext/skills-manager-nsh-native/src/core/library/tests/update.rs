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
    .map(|outcome| {
        assert!(outcome.copy_failures.is_empty());
        outcome.skill
    })
}

#[test]
fn same_size_resource_update_replaces_library_and_deployed_copy() {
    let (temp, repo, store) = setup();
    let before = add_existing(&repo, &store, "one", source("owner/repo"), "demo", "body");
    let staged = || {
        let download = downloaded(&repo, "demo", "body");
        fs::write(download.skill_root.join("image.SVG"), b"first").unwrap();
        download
    };
    let context = test_context(false);
    apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        staged,
        &context,
    )
    .unwrap();
    let installed = stored(&store, &before.id);
    let root = repo.skill_path("demo").unwrap();
    let copy = deploy_copy_to_agent(
        &repo,
        &store,
        &temp.path().join("home"),
        "one",
        &temp.path().join("agent"),
    );
    fs::write(root.join("image.SVG"), b"local").unwrap();
    fs::write(copy.join("image.SVG"), b"local").unwrap();
    let updated = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || {
            let download = staged();
            fs::write(download.skill_root.join("image.SVG"), b"newer").unwrap();
            download
        },
        &context,
    )
    .unwrap();
    assert_ne!(installed.baseline_hash, updated.baseline_hash);
    assert_eq!(installed.protection_hash, updated.protection_hash);
    assert_eq!(fs::read(root.join("image.SVG")).unwrap(), b"newer");
    assert_eq!(fs::read(copy.join("image.SVG")).unwrap(), b"newer");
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
    // validate_update is read-only: local_state is only persisted at commit.
    assert_eq!(stored(&store, "one").local_state, LocalState::Clean);
    assert_eq!(
        stored(&store, "one").installed_revision,
        Some("b".repeat(40))
    );

    let commit_error = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "updated"),
        &context,
    )
    .unwrap_err();
    assert_eq!(commit_error.code, ErrorCode::LocalModified);
    assert_eq!(stored(&store, "one").local_state, LocalState::Modified);
    assert!(staging_entries(&repo).is_empty());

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
    let before = add_existing(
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
    assert_eq!(stored(&store, "one"), before);
    assert_eq!(
        Some(content_hash(&skill_path(&repo, "demo")).unwrap()),
        before.baseline_hash
    );
    assert_eq!(
        fs::read_dir(repo.root().join("recovery")).unwrap().count(),
        0
    );
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn update_keeps_missing_local_files_and_record_unchanged() {
    let (_temp, repo, store) = setup();
    let existing = add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    fs::remove_dir_all(skill_path(&repo, "demo")).unwrap();
    let context = test_context(false);

    let error =
        validate_update(&repo, &store, "one", UpdateConflictPolicy::Reject, &context).unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "library_missing");

    let error = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "updated"),
        &context,
    )
    .unwrap_err();

    assert_eq!(error.details.unwrap()["reason"], "library_missing");
    assert!(!skill_path(&repo, "demo").exists());
    assert_eq!(stored(&store, "one"), existing);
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
        .update_skill_after_update("one", None, &committed_hash, &committed_hash, 2, None)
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

#[test]
fn unchanged_update_refuses_a_modified_deployed_copy() {
    let (temp, repo, store) = setup();
    let before = add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let home = temp.path().join("home");
    let agent_root = temp.path().join("agent-skills");
    let copy = deploy_copy_to_agent(&repo, &store, &home, "one", &agent_root);
    fs::write(
        copy.join("SKILL.md"),
        "---\nname: demo\ndescription: Demo skill\n---\nuser edit in copy",
    )
    .unwrap();
    let context = test_context(false);

    let error = apply_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || downloaded(&repo, "demo", "content"),
        &context,
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(
        error
            .details
            .as_ref()
            .and_then(|value| value["reason"].as_str()),
        Some("copy_modified")
    );
    assert!(
        fs::read_to_string(copy.join("SKILL.md"))
            .unwrap()
            .contains("user edit in copy")
    );
    assert_eq!(stored(&store, "one"), before);
    drop(error);
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn commit_update_returns_committed_skill_with_copy_failures() {
    let (temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let home = temp.path().join("home");
    let agent_root = temp.path().join("agent-skills");
    let copy = deploy_copy_to_agent(&repo, &store, &home, "one", &agent_root);

    let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink_events = events.clone();
    let fault_path = copy.clone();
    let fired = std::sync::atomic::AtomicBool::new(false);
    let context = OperationContext::new(
        crate::core::tasks::CancellationToken::new(),
        std::sync::Arc::new(move |event| {
            sink_events.lock().unwrap().push(event.clone());
            if matches!(
                event,
                crate::core::operations::OperationEvent::LibraryChanged
            ) && !fired.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                // Break the copy between the database commit and copy refresh.
                fs::remove_dir_all(&fault_path).unwrap();
                fs::write(&fault_path, b"not a directory").unwrap();
            }
        }),
    );
    let item = downloaded(&repo, "demo", "updated");
    let root_relpath = stored(&store, "one").root_relpath;

    let outcome = commit_update(
        &repo,
        &store,
        &item,
        UpdateCommit {
            skill_id: "one".to_string(),
            expected_root_relpath: root_relpath,
            policy: UpdateConflictPolicy::Reject,
            progress: progress("installing", false),
        },
        &context,
    )
    .unwrap();
    drop(item);

    assert_eq!(outcome.copy_failures.len(), 1);
    assert_eq!(fs::read(&copy).unwrap(), b"not a directory");
    assert_eq!(outcome.skill.local_state, LocalState::Clean);
    assert!(read_skill_md(&repo, "demo").contains("updated"));
    assert_eq!(stored(&store, "one"), outcome.skill);
    assert!(events.lock().unwrap().iter().any(|event| matches!(
        event,
        crate::core::operations::OperationEvent::LibraryChanged
    )));
    assert!(staging_entries(&repo).is_empty());
}
