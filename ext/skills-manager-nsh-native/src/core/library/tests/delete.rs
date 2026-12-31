use super::common::*;
use crate::core::error::Result;
use crate::core::library::manage::delete_skill;
use crate::core::model::DeletedItem;
use crate::core::operations::test_context;

fn run_delete(
    repo: &CentralRepo,
    store: &Arc<Store>,
    id: &str,
    confirm_modified: bool,
) -> Result<DeletedItem> {
    delete_skill(repo, store, id, confirm_modified, &test_context(false))
}

#[test]
fn delete_removes_the_local_copy_and_the_record_immediately() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );

    let item = run_delete(&repo, &store, "one", false).unwrap();

    assert_eq!(item.id, "one");
    assert_eq!(item.display_name, "demo");
    assert!(store.skill("one").unwrap().is_none());
    assert!(!skill_path(&repo, "demo").exists());
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn missing_library_deletion_retracts_dangling_links_and_allows_a_fresh_install() {
    let (temp, repo, store) = setup();
    let skill = add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "original",
    );
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let root = temp.path().join("agent");
    store
        .insert_agent(&crate::core::model::AgentRecord {
            key: "test_agent".to_owned(),
            display_name: "Test Agent".to_owned(),
            global_skills_path: crate::core::agents::paths::display(&root),
            project_skills_path: None,
        })
        .unwrap();
    let toggle = |enabled| {
        crate::core::deploy::service::set(
            &store,
            &repo,
            &home,
            crate::core::deploy::service::DeploymentRequest {
                agent_key: "test_agent",
                skill_id: &skill.id,
                enabled,
                mode: Some(crate::core::model::DeployMode::Link),
                scope: crate::core::deploy::service::DeploymentScope::Global,
            },
            &test_context(false),
        )
    };
    toggle(true).unwrap();
    let library = repo.skill_path("demo").unwrap();
    let moved = temp.path().join("moved");
    fs::rename(&library, &moved).unwrap();
    toggle(false).unwrap();
    assert!(fs::symlink_metadata(root.join("demo")).is_err());
    fs::rename(&moved, &library).unwrap();
    toggle(true).unwrap();
    fs::rename(&library, &moved).unwrap();
    run_delete(&repo, &store, &skill.id, false).unwrap();
    assert!(fs::symlink_metadata(root.join("demo")).is_err());
    assert!(
        store
            .deployment_records_for_skill(&skill.id)
            .unwrap()
            .is_empty()
    );
    let staged = downloaded(&repo, "demo", "fresh");
    let source = crate::core::library::install::validate_install_source(
        &repo,
        &store,
        source("owner/repo"),
        &test_context(false),
    )
    .unwrap();
    let installed = crate::core::library::install::commit_prepared(
        &repo,
        &store,
        &staged,
        Some(source),
        None,
        &test_context(false),
        crate::core::library::common::progress("installing", false),
    )
    .unwrap()
    .skill;
    assert_ne!(installed.id, skill.id);
    assert_eq!(installed.root_relpath, "demo");
    assert!(
        fs::read_to_string(library.join("SKILL.md"))
            .unwrap()
            .contains("fresh")
    );
    assert!(
        fs::read_to_string(moved.join("SKILL.md"))
            .unwrap()
            .contains("original")
    );
}

#[test]
fn delete_requires_confirmation_before_discarding_local_changes() {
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
    fs::write(
        path.join("SKILL.md"),
        "---\nname: demo\ndescription: Demo skill\n---\nedited",
    )
    .unwrap();

    let error = run_delete(&repo, &store, "one", false).unwrap_err();

    assert_eq!(error.code, ErrorCode::LocalModified);
    assert!(path.join("SKILL.md").is_file());
    assert_eq!(stored(&store, "one").local_state, LocalState::Modified);
    assert!(staging_entries(&repo).is_empty());

    let item = run_delete(&repo, &store, "one", true).unwrap();

    assert_eq!(item.id, "one");
    assert!(store.skill("one").unwrap().is_none());
    assert!(!path.exists());
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn delete_restores_the_directory_when_the_database_delete_fails() {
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
            "CREATE TRIGGER reject_delete BEFORE DELETE ON skills
             BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END;",
        )
        .unwrap();
    drop(connection);

    let error = run_delete(&repo, &store, "one", false).unwrap_err();

    assert_eq!(error.code, ErrorCode::Database);
    assert!(skill_path(&repo, "demo").join("SKILL.md").is_file());
    assert_eq!(stored(&store, "one").root_relpath, "demo");
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn delete_keeps_original_files_outside_staging_when_restoring_is_blocked() {
    let (_temp, repo, store) = setup();
    let before = add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "original content",
    );
    let original = skill_path(&repo, "demo");
    let blocker = rusqlite::Connection::open(repo.database_path()).unwrap();
    blocker
        .execute_batch(
            "CREATE TRIGGER reject_delete BEFORE DELETE ON skills
         BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END;
         BEGIN IMMEDIATE;",
        )
        .unwrap();
    let error = std::thread::scope(|scope| {
        let deletion = scope.spawn(|| run_delete(&repo, &store, "one", false));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while original.exists() {
            assert!(
                !deletion.is_finished(),
                "deletion ended before moving the original files"
            );
            assert!(
                std::time::Instant::now() < deadline,
                "moving the original files timed out"
            );
            std::thread::yield_now();
        }
        fs::create_dir(&original).unwrap();
        blocker.execute_batch("ROLLBACK;").unwrap();
        deletion.join().unwrap().unwrap_err()
    });

    let details = error.details.unwrap();
    assert_eq!(details["reason"], "library_rollback_failed");
    let backup = std::path::Path::new(details["backupPath"].as_str().unwrap());
    assert!(backup.starts_with(repo.root().join("recovery")));
    repo.sweep_staging_orphans().unwrap();
    assert!(
        fs::read_to_string(backup.join("SKILL.md"))
            .unwrap()
            .contains("original content")
    );
    assert_eq!(stored(&store, "one"), before);
    assert_eq!(fs::read_dir(&original).unwrap().count(), 0);
}

#[test]
fn delete_of_missing_files_protects_deployed_copies_and_releases_presets() {
    let (temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let preset = store.insert_preset("Demo", "demo").unwrap();
    store.add_preset_skill(&preset.id, "one").unwrap();
    let copy = deploy_copy_to_agent(
        &repo,
        &store,
        &temp.path().join("home"),
        "one",
        &temp.path().join("agent-skills"),
    );
    let original = fs::read_to_string(copy.join("SKILL.md")).unwrap();
    let moved = temp.path().join("moved-demo");
    fs::rename(skill_path(&repo, "demo"), &moved).unwrap();
    fs::write(copy.join("SKILL.md"), "user-edited copy").unwrap();

    let error = run_delete(&repo, &store, "one", false).unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "copy_modified");
    assert!(store.skill("one").unwrap().is_some());
    assert_eq!(store.preset_skill_ids(&preset.id).unwrap(), ["one"]);
    assert_eq!(
        fs::read_to_string(copy.join("SKILL.md")).unwrap(),
        "user-edited copy"
    );
    fs::write(copy.join("SKILL.md"), original).unwrap();

    let item = run_delete(&repo, &store, "one", false).unwrap();

    assert_eq!(item.id, "one");
    assert!(store.skill("one").unwrap().is_none());
    assert!(store.preset_skill_ids(&preset.id).unwrap().is_empty());
    assert!(!copy.exists());
    assert!(moved.join("SKILL.md").is_file());
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn delete_of_a_missing_skill_reports_not_found() {
    let (_temp, repo, store) = setup();

    let error = run_delete(&repo, &store, "missing", false).unwrap_err();

    assert_eq!(error.code, ErrorCode::NotFound);
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn a_cancelled_delete_processes_nothing() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let context = crate::core::operations::test_context(true);

    let error = delete_skill(&repo, &store, "one", true, &context).unwrap_err();

    assert_eq!(error.code, ErrorCode::Cancelled);
    assert!(store.skill("one").unwrap().is_some());
    assert!(skill_path(&repo, "demo").join("SKILL.md").is_file());
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn delete_cleanup_failure_downgrades_to_warning_and_sweep_cleans_leftovers() {
    let (_temp, repo, _store) = setup();
    let skill_dir = skill_path(&repo, "demo");
    write_skill(&skill_dir, "demo", "content");
    let staging_path = repo.staging_path("delete-locked").unwrap();
    fs::create_dir_all(&staging_path).unwrap();
    fs::write(staging_path.join("locked.txt"), b"locked").unwrap();
    #[cfg(windows)]
    let _guard = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(staging_path.join("locked.txt"))
            .unwrap()
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&staging_path, fs::Permissions::from_mode(0o555)).unwrap();
    }
    let mut item = DeletedItem {
        id: "one".to_string(),
        display_name: "demo".to_string(),
        cleanup_warning: None,
    };

    crate::core::library::manage::cleanup_deleted_skill_dir(&staging_path, &mut item);

    assert_eq!(item.id, "one");
    assert!(item.cleanup_warning.is_some());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&staging_path, fs::Permissions::from_mode(0o755));
    }
    #[cfg(windows)]
    drop(_guard);
    assert_eq!(repo.sweep_staging_orphans().unwrap(), 1);
    assert!(staging_entries(&repo).is_empty());
}
