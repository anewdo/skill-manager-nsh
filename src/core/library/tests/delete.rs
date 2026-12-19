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
fn delete_of_missing_files_only_removes_the_record() {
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

    let item = run_delete(&repo, &store, "one", false).unwrap();

    assert_eq!(item.id, "one");
    assert!(store.skill("one").unwrap().is_none());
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
