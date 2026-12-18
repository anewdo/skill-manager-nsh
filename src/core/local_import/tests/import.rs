use std::sync::Mutex;

use super::common::*;
use crate::core::content_identity::content_hash;
use crate::core::deploy::baseline;
use crate::core::model::{DeployMode, DeploymentRecord, LocalState};
use crate::core::operations::{JobEvent, JobEventSink};

#[test]
fn imports_source_free_content_and_reuses_it_without_duplicate_events() {
    let (temp, repo, store, session) = setup();
    let root = temp.path().join("input");
    write_skill(&root, "demo", "原始内容\r\n");
    fs::write(root.join("binary.dat"), [0, 13, 10, 255]).unwrap();
    let before = fs::read(root.join("SKILL.md")).unwrap();
    let discovery = add(&session, &repo, &[&root]);
    let queue = OperationQueue::new();
    let changes = Arc::new(Mutex::new(0));
    let event_store = store.clone();
    let event_repo = repo.clone();
    let event_changes = changes.clone();
    let sink: JobEventSink = Arc::new(move |event| {
        if event == JobEvent::LibraryChanged {
            *event_changes.lock().unwrap() += 1;
            assert!(event_store.list_skills().unwrap().len() == 1);
            assert!(event_repo.skill_path("demo").unwrap().exists());
        }
    });
    let batch = session
        .prepare(&[ids(&discovery)[0].clone(), ids(&discovery)[0].clone()])
        .unwrap();
    let (job_repo, job_store) = (repo.clone(), store.clone());
    let report = run_blocking(
        &queue,
        OperationKind::ImportLocal,
        "import".to_string(),
        sink,
        move |context| batch.run(&job_repo, &job_store, &context),
    )
    .unwrap();
    assert_eq!(report.items.len(), 1);
    assert_eq!(report.items[0].status, ImportStatus::Added);
    let skill = report.items[0].skill.as_ref().unwrap();
    let source = skill.source.as_ref().unwrap();
    assert_eq!(source.source_type, crate::core::model::SourceType::Folder);
    assert_eq!(
        source.path.as_deref(),
        Some(crate::core::agents::paths::display(&root).as_str())
    );
    assert_eq!(
        source.source_key,
        format!("folder:{}", crate::core::agents::paths::path_key(&root))
    );
    assert!(skill.installed_revision.is_none());
    assert_eq!(skill.local_state, LocalState::Clean);
    assert_eq!(skill.baseline_hash, skill.current_hash);
    assert_eq!(
        skill.baseline_hash.as_deref(),
        Some(content_hash(&root).unwrap().as_str())
    );
    assert_eq!(
        fs::read(repo.skill_path("demo").unwrap().join("binary.dat")).unwrap(),
        [0, 13, 10, 255]
    );
    assert_eq!(fs::read(root.join("SKILL.md")).unwrap(), before);
    assert_eq!(*changes.lock().unwrap(), 1);
    assert!(session.snapshot().candidates.is_empty());
    let second = add(&session, &repo, &[&root]);
    let report = import(&session, &repo, &store, &ids(&second));
    assert_eq!(report.items[0].status, ImportStatus::Existing);
    assert_eq!(report.items[0].skill.as_ref().unwrap().id, skill.id);
    assert_eq!(store.list_skills().unwrap().len(), 1);
    wait_staged_empty(&repo);
}

#[test]
fn local_import_records_its_source_on_an_identical_entry_without_a_source() {
    let (temp, repo, store, session) = setup();
    let root = temp.path().join("input");
    write_skill(&root, "demo", "one");
    let discovery = add(&session, &repo, &[&root]);
    let first = import(&session, &repo, &store, &ids(&discovery));
    let skill = first.items[0].skill.clone().unwrap();
    store.update_skill_source(&skill.id, None, 2).unwrap();

    let discovery = add(&session, &repo, &[&root]);
    let second = import(&session, &repo, &store, &ids(&discovery));
    assert_eq!(second.items[0].status, ImportStatus::Existing);
    let stored = store.skill(&skill.id).unwrap().unwrap();
    let source = stored.source.as_ref().unwrap();
    assert_eq!(source.source_type, crate::core::model::SourceType::Folder);
    assert_eq!(
        source.path.as_deref(),
        Some(crate::core::agents::paths::display(&root).as_str())
    );
}

#[test]
fn reimporting_a_changed_folder_updates_the_existing_skill_and_overwrites_deployed_copies() {
    let (temp, repo, store, session) = setup();
    let root = temp.path().join("input");
    write_skill(&root, "demo", "one");
    let discovery = add(&session, &repo, &[&root]);
    let first = import(&session, &repo, &store, &ids(&discovery));
    let skill = first.items[0].skill.clone().unwrap();
    let library_path = repo.skill_path("demo").unwrap();

    let target_root = temp.path().join("agent").join("skills");
    let target = store.ensure_global_target("codex", &target_root).unwrap();
    let deployed_path = target_root.join("demo");
    write_skill(&deployed_path, "demo", "old deployed copy");
    let record = DeploymentRecord {
        target_id: target.id.clone(),
        target_root: target.root_path.clone(),
        skill_id: skill.id.clone(),
        dir_name: "demo".to_owned(),
        dir_key: crate::core::agents::paths::name_key("demo"),
        mode: DeployMode::Copy,
        deployed_hash: Some(baseline::compute(&library_path).unwrap()),
    };
    store.commit_deployment_add(&record, "no-pending").unwrap();
    write_skill(&library_path, "demo", "manual library edit");
    write_skill(&root, "demo", "two");

    let discovery = add(&session, &repo, &[&root]);
    let report = import(&session, &repo, &store, &ids(&discovery));

    assert_eq!(report.items[0].status, ImportStatus::Updated);
    assert_eq!(report.items[0].skill.as_ref().unwrap().id, skill.id);
    assert_eq!(store.list_skills().unwrap().len(), 1);
    assert!(
        fs::read_to_string(library_path.join("SKILL.md"))
            .unwrap()
            .ends_with("two")
    );
    assert!(
        fs::read_to_string(deployed_path.join("SKILL.md"))
            .unwrap()
            .ends_with("two")
    );
    let updated = store.deployment_records_for_skill(&skill.id).unwrap();
    assert_eq!(updated.len(), 1);
    assert_eq!(
        updated[0].deployed_hash.as_deref(),
        Some(baseline::compute(&library_path).unwrap().as_str())
    );
    wait_staged_empty(&repo);
}

#[test]
fn identical_remote_content_preserves_its_source_and_different_content_gets_a_suffix() {
    let (temp, repo, store, session) = setup();
    let root = temp.path().join("input");
    write_skill(&root, "demo", "one");
    let discovery = add(&session, &repo, &[&root]);
    let first = import(&session, &repo, &store, &ids(&discovery));
    let mut existing = first.items[0].skill.clone().unwrap();
    store.delete_skill_record(&existing.id).unwrap();
    existing.source =
        Some(crate::core::sources::skills_sh::marketplace_source("owner/repo", "demo").unwrap());
    store.insert_skill(&existing).unwrap();
    let discovery = add(&session, &repo, &[&root]);
    let same = import(&session, &repo, &store, &ids(&discovery));
    assert_eq!(same.items[0].status, ImportStatus::Existing);
    assert_eq!(same.items[0].skill.as_ref().unwrap(), &existing);
    write_skill(&root, "demo", "two");
    let discovery = add(&session, &repo, &[&root]);
    let different = import(&session, &repo, &store, &ids(&discovery));
    assert_eq!(
        different.items[0].skill.as_ref().unwrap().root_relpath,
        "demo-2"
    );
    assert!(
        fs::read_to_string(repo.skill_path("demo").unwrap().join("SKILL.md"))
            .unwrap()
            .ends_with("one")
    );
    assert_eq!(store.list_skills().unwrap().len(), 2);
}

#[test]
fn metadata_changes_require_rescan_while_body_changes_use_current_files() {
    let (temp, repo, store, session) = setup();
    let root = temp.path().join("input");
    write_skill(&root, "demo", "one");
    let original = add(&session, &repo, &[&root]);
    write_skill(&root, "changed", "two");
    let failed = import(&session, &repo, &store, &ids(&original));
    assert_eq!(
        failed.items[0].error.as_ref().unwrap().code,
        ErrorCode::Conflict
    );
    assert!(store.list_skills().unwrap().is_empty());
    assert_eq!(ids(&session.snapshot()), ids(&original));
    let rescanned = session.rescan(&repo, &store, &temp.path().join("home"));
    assert_ne!(ids(&rescanned), ids(&original));
    assert!(session.prepare(&ids(&original)).is_err());
    write_skill(&root, "changed", "最新正文");
    let report = import(&session, &repo, &store, &ids(&rescanned));
    assert_eq!(report.items[0].status, ImportStatus::Added);
    assert!(
        fs::read_to_string(repo.skill_path("changed").unwrap().join("SKILL.md"))
            .unwrap()
            .ends_with("最新正文")
    );
    wait_staged_empty(&repo);
}

#[test]
fn a_missing_root_fails_only_its_item_and_successful_candidates_are_removed() {
    let (temp, repo, store, session) = setup();
    let root = temp.path().join("input");
    write_skill(&root.join("a"), "missing", "one");
    write_skill(&root.join("b"), "valid", "two");
    let discovery = add(&session, &repo, &[&root]);
    fs::remove_dir_all(root.join("a")).unwrap();
    let report = import(&session, &repo, &store, &ids(&discovery));
    assert_eq!(report.items[0].status, ImportStatus::Failed);
    assert_eq!(report.items[1].status, ImportStatus::Added);
    assert_eq!(session.snapshot().candidates.len(), 1);
    assert_eq!(store.list_skills().unwrap().len(), 1);
    wait_staged_empty(&repo);
}

#[test]
fn database_failure_rolls_back_one_item_continues_and_emits_only_for_commits() {
    let (temp, repo, store, session) = setup();
    let root = temp.path().join("input");
    write_skill(&root.join("a"), "bad", "one");
    write_skill(&root.join("b"), "good", "two");
    let discovery = add(&session, &repo, &[&root]);
    let _db = fail_insert(&repo);
    let queue = OperationQueue::new();
    let changes = Arc::new(Mutex::new(0));
    let event_changes = changes.clone();
    let sink: JobEventSink = Arc::new(move |event| {
        if event == JobEvent::LibraryChanged {
            *event_changes.lock().unwrap() += 1;
        }
    });
    let batch = session.prepare(&ids(&discovery)).unwrap();
    let (job_repo, job_store) = (repo.clone(), store.clone());
    let report = run_blocking(
        &queue,
        OperationKind::ImportLocal,
        "import".to_string(),
        sink,
        move |context| batch.run(&job_repo, &job_store, &context),
    )
    .unwrap();
    assert_eq!(
        report.items[0].error.as_ref().unwrap().code,
        ErrorCode::Database
    );
    assert_eq!(report.items[1].status, ImportStatus::Added);
    assert!(!repo.skill_path("bad").unwrap().exists());
    assert_eq!(store.list_skills().unwrap().len(), 1);
    assert_eq!(session.snapshot().candidates[0].name, "bad");
    wait_staged_empty(&repo);
    assert_eq!(*changes.lock().unwrap(), 1);
}

#[cfg(any(windows, unix))]
#[test]
fn a_candidate_root_replaced_by_a_link_cannot_be_imported() {
    let (temp, repo, store, session) = setup();
    let root = temp.path().join("input");
    let outside = temp.path().join("outside");
    write_skill(&root, "demo", "one");
    write_skill(&outside, "external", "sentinel");
    let discovery = add(&session, &repo, &[&root]);
    fs::rename(&root, temp.path().join("original")).unwrap();
    directory_link(&outside, &root);
    let report = import(&session, &repo, &store, &ids(&discovery));
    assert_eq!(
        report.items[0].error.as_ref().unwrap().code,
        ErrorCode::UnsafePath
    );
    assert!(store.list_skills().unwrap().is_empty());
    assert!(
        fs::read_to_string(outside.join("SKILL.md"))
            .unwrap()
            .ends_with("sentinel")
    );
    wait_staged_empty(&repo);
}

#[test]
fn a_skill_containing_the_repository_staging_directory_cannot_import_itself() {
    let (temp, repo, store, session) = setup();
    write_skill(temp.path(), "ancestor", "one");
    let discovery = add(&session, &repo, &[temp.path()]);
    assert_eq!(discovery.candidates.len(), 1);
    let report = import(&session, &repo, &store, &ids(&discovery));
    assert_eq!(
        report.items[0].error.as_ref().unwrap().code,
        ErrorCode::UnsafePath
    );
    wait_staged_empty(&repo);
    assert!(store.list_skills().unwrap().is_empty());
}
