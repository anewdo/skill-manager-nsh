use std::sync::atomic::{AtomicBool, Ordering};

use super::common::*;
use crate::core::error::Result;
use crate::core::library::common::progress;
use crate::core::library::install::{self, CommitOutcome};
use crate::core::model::OperationKind;
use crate::core::operations::OperationQueue;
use crate::core::test_support::run_job;

fn run_install(
    repo: &CentralRepo,
    store: &Arc<Store>,
    source: SkillSource,
    downloaded: DownloadedSkill,
) -> Result<CommitOutcome> {
    let queue = OperationQueue::new();
    let job_repo = repo.clone();
    let job_store = store.clone();
    run_job(&queue, OperationKind::Install, move |context| {
        let source = install::prepare_install_source(&job_repo, &job_store, source, &context)?;
        context.progress(progress("downloading", true))?;
        context.progress(progress("validating", true))?;
        context.run_local(move |lane| {
            install::commit_prepared(
                &job_repo,
                &job_store,
                &downloaded,
                Some(source),
                &lane,
                progress("installing", false),
            )
        })
    })
}

#[test]
fn fresh_install_commits_files_lineage_and_content_identity() {
    let (_temp, repo, store) = setup();
    let skill = run_install(
        &repo,
        &store,
        source("owner/repo"),
        downloaded(&repo, "demo", "fresh"),
    )
    .unwrap()
    .skill;

    assert_eq!(skill.root_relpath, "demo");
    assert_eq!(skill.local_state, LocalState::Clean);
    assert_eq!(skill.installed_revision, Some("a".repeat(40)));
    assert_eq!(
        skill.source.as_ref().unwrap().digest.as_deref(),
        Some("sha256:test")
    );
    assert_eq!(skill.baseline_hash, skill.current_hash);
    let path = repo.skill_path("demo").unwrap();
    assert!(path.join("SKILL.md").is_file());
    assert_eq!(store.skill(&skill.id).unwrap(), Some(skill));
    assert_eq!(fs::read_dir(repo.staging_dir()).unwrap().count(), 0);
}

#[test]
fn marketplace_install_persists_the_resolved_directory_and_original_entry_id() {
    let (_temp, repo, store) = setup();
    let source =
        crate::core::sources::skills_sh::marketplace_source("owner/repo", "market-name").unwrap();
    let mut content = downloaded(&repo, "display-name", "fresh");
    content.relative_root = "skills/real-directory".to_string();
    let skill = run_install(&repo, &store, source, content).unwrap().skill;
    let source = skill.source.as_ref().unwrap();
    assert_eq!(source.source_key, "github:owner/repo/skills/real-directory");
    assert_eq!(source.subpath.as_deref(), Some("skills/real-directory"));
    assert_eq!(source.marketplace_skill_id.as_deref(), Some("market-name"));
    assert!(source.git_ref.is_none());
    assert_eq!(
        Store::open(&repo).unwrap().skill(&skill.id).unwrap(),
        Some(skill)
    );
}

#[test]
fn same_lineage_conflicts_before_download_without_overwriting_files() {
    let (_temp, repo, store) = setup();
    let existing = add_existing(
        &repo,
        &store,
        "existing",
        source("owner/repo"),
        "demo",
        "original",
    );
    let queue = OperationQueue::new();
    let called = Arc::new(AtomicBool::new(false));
    let job_called = called.clone();
    let job_repo = repo.clone();
    let job_store = store.clone();
    let result: Result<()> = run_job(&queue, OperationKind::Install, move |context| {
        install::prepare_install_source(&job_repo, &job_store, source("owner/repo"), &context)?;
        job_called.store(true, Ordering::Release);
        Err(AppError::internal("download should not run"))
    });

    assert!(!called.load(Ordering::Acquire));
    let error = result.unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(error.details.unwrap()["skillId"], "existing");
    let content = fs::read_to_string(skill_path(&repo, "demo").join("SKILL.md")).unwrap();
    assert!(content.contains("original"));
    assert_eq!(store.skill("existing").unwrap(), Some(existing));
}

#[test]
fn installs_with_a_suffix_and_reports_an_unmanaged_same_named_directory() {
    let (_temp, repo, store) = setup();
    let orphan = repo.skills_root().join("demo");
    write_skill(&orphan, "demo", "same");

    let outcome = run_install(
        &repo,
        &store,
        source("owner/repo"),
        downloaded(&repo, "demo", "same"),
    )
    .unwrap();

    assert_eq!(outcome.unmanaged_copy.as_deref(), Some("demo"));
    assert_eq!(outcome.skill.root_relpath, "demo-2");
    let orphan_content = fs::read_to_string(orphan.join("SKILL.md")).unwrap();
    assert!(orphan_content.contains("same"));
    let installed_content =
        fs::read_to_string(skill_path(&repo, "demo-2").join("SKILL.md")).unwrap();
    assert!(installed_content.contains("same"));
}

#[test]
fn reinstalls_a_lineage_whose_local_files_were_deleted() {
    let (_temp, repo, store) = setup();
    let existing = add_existing(
        &repo,
        &store,
        "existing",
        source("owner/repo"),
        "demo",
        "original",
    );
    fs::remove_dir_all(skill_path(&repo, "demo")).unwrap();

    let restored = run_install(
        &repo,
        &store,
        source("owner/repo"),
        downloaded(&repo, "demo", "restored"),
    )
    .unwrap()
    .skill;

    assert_ne!(restored.id, existing.id);
    assert_eq!(restored.root_relpath, "demo");
    assert_eq!(restored.local_state, LocalState::Clean);
    assert_eq!(store.skill("existing").unwrap(), None);
    assert_eq!(store.skill(&restored.id).unwrap(), Some(restored.clone()));
    let content = fs::read_to_string(skill_path(&repo, "demo").join("SKILL.md")).unwrap();
    assert!(content.contains("restored"));
}

#[test]
fn identical_content_from_another_source_reuses_the_existing_record() {
    let (_temp, repo, store) = setup();
    let existing = add_existing(
        &repo,
        &store,
        "existing",
        source("owner/repo"),
        "demo",
        "same",
    );
    let reused = run_install(
        &repo,
        &store,
        source("other/repo"),
        downloaded(&repo, "demo", "same"),
    )
    .unwrap()
    .skill;

    assert_eq!(reused, existing);
    assert_eq!(store.list_skills().unwrap().len(), 1);
    assert!(!repo.skill_path("demo-2").unwrap().exists());
}

#[test]
fn same_name_with_different_content_uses_a_numeric_suffix() {
    let (_temp, repo, store) = setup();
    add_existing(
        &repo,
        &store,
        "existing",
        source("owner/repo"),
        "demo",
        "one",
    );
    let skill = run_install(
        &repo,
        &store,
        source("other/repo"),
        downloaded(&repo, "demo", "two"),
    )
    .unwrap()
    .skill;

    assert_eq!(skill.root_relpath, "demo-2");
    assert!(
        repo.skill_path("demo-2")
            .unwrap()
            .join("SKILL.md")
            .is_file()
    );
    assert_eq!(store.list_skills().unwrap().len(), 2);
}

#[test]
fn an_untracked_existing_target_is_never_overwritten() {
    let (_temp, repo, store) = setup();
    let target = repo.skill_path("demo").unwrap();
    write_skill(&target, "demo", "user files");
    fs::write(target.join("sentinel.txt"), "keep").unwrap();

    let outcome = run_install(
        &repo,
        &store,
        source("owner/repo"),
        downloaded(&repo, "demo", "download"),
    )
    .unwrap();

    assert_eq!(outcome.unmanaged_copy.as_deref(), Some("demo"));
    assert_eq!(outcome.skill.root_relpath, "demo-2");
    assert_eq!(
        fs::read_to_string(target.join("sentinel.txt")).unwrap(),
        "keep"
    );
    assert_eq!(store.list_skills().unwrap().len(), 1);
}

#[test]
fn database_failure_rolls_the_moved_directory_back_to_staging() {
    let (_temp, repo, store) = setup();
    let connection = rusqlite::Connection::open(repo.database_path()).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER reject_install BEFORE INSERT ON skills
             BEGIN SELECT RAISE(ABORT, 'forced insert failure'); END;",
        )
        .unwrap();
    drop(connection);

    let error = run_install(
        &repo,
        &store,
        source("owner/repo"),
        downloaded(&repo, "demo", "download"),
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::Database);
    assert!(!repo.skill_path("demo").unwrap().exists());
    assert!(store.list_skills().unwrap().is_empty());
    assert_eq!(fs::read_dir(repo.staging_dir()).unwrap().count(), 0);
}
