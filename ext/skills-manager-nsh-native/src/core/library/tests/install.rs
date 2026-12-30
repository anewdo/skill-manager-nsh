use super::common::*;
use crate::core::error::Result;
use crate::core::library::common::progress;
use crate::core::library::install::{self, CommitOutcome};
use crate::core::operations::test_context;

fn run_install(
    repo: &CentralRepo,
    store: &Arc<Store>,
    source: SkillSource,
    downloaded: DownloadedSkill,
) -> Result<CommitOutcome> {
    let context = test_context(false);
    let source = install::validate_install_source(repo, store, source, &context)?;
    install::commit_prepared(
        repo,
        store,
        &downloaded,
        Some(source),
        None,
        &context,
        progress("installing", false),
    )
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
    let error =
        install::validate_install_source(&repo, &store, source("owner/repo"), &test_context(false))
            .unwrap_err();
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
    assert_eq!(outcome.skill.display_name, "demo-2");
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

    assert_eq!(skill.display_name, "demo-2");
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
    assert_eq!(outcome.skill.display_name, "demo-2");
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

#[test]
fn cancelled_reinstall_keeps_a_stale_lineage_record_until_commit() {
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

    // Validation is read-only: the stale record survives validation and a
    // download cancellation (represented by a cancelled commit context).
    let validated =
        install::validate_install_source(&repo, &store, source("owner/repo"), &test_context(false))
            .unwrap();
    assert_eq!(validated.source_key, source("owner/repo").source_key);
    assert_eq!(store.skill("existing").unwrap(), Some(existing.clone()));

    let cancelled = install::commit_prepared(
        &repo,
        &store,
        &downloaded(&repo, "demo", "restored"),
        Some(source("owner/repo")),
        None,
        &test_context(true),
        progress("installing", false),
    )
    .unwrap_err();
    assert_eq!(cancelled.code, ErrorCode::Cancelled);
    assert_eq!(store.skill("existing").unwrap(), Some(existing));

    let restored = run_install(
        &repo,
        &store,
        source("owner/repo"),
        downloaded(&repo, "demo", "restored"),
    )
    .unwrap()
    .skill;
    assert_ne!(restored.id, "existing");
    assert!(store.skill("existing").unwrap().is_none());
}

#[test]
fn local_reimport_refuses_to_overwrite_modified_copies() {
    let (temp, repo, store) = setup();
    let source_root = temp.path().join("source/alpha");
    write_skill(&source_root, "alpha", "first");
    let source = {
        let path = crate::core::agents::paths::display(&source_root);
        SkillSource {
            source_type: crate::core::model::SourceType::Folder,
            source_key: format!(
                "folder:{}",
                crate::core::agents::paths::path_key(&source_root)
            ),
            marketplace_skill_id: None,
            repository: None,
            git_ref: None,
            subpath: None,
            url: None,
            path: Some(path),
            digest: None,
        }
    };
    let local_source = {
        let metadata = crate::core::metadata::SkillMetadata {
            name: "alpha".to_string(),
            description: "Demo skill".to_string(),
        };
        let staged = crate::core::local_import::staging::stage_skill(
            &repo.staging_dir(),
            &source_root,
            &metadata,
            &test_context(false),
        )
        .unwrap();
        let outcome = install::commit_prepared(
            &repo,
            &store,
            &staged,
            Some(source.clone()),
            None,
            &test_context(false),
            progress("installing", false),
        )
        .unwrap();
        outcome.skill
    };

    let home = temp.path().join("home");
    let agent_root = temp.path().join("agent-skills");
    let copy = deploy_copy_to_agent(&repo, &store, &home, &local_source.id, &agent_root);
    fs::write(
        copy.join("SKILL.md"),
        "---\nname: alpha\ndescription: Demo skill\n---\nuser edit in copy",
    )
    .unwrap();

    for (body, authorize) in [("first", false), ("second", false), ("second", true)] {
        write_skill(&source_root, "alpha", body);
        let library_root = skill_path(&repo, &local_source.root_relpath);
        if authorize {
            write_skill(&library_root, "alpha", "library edit");
        }
        let confirmation = install::LocalReimportConfirmation {
            skill_id: local_source.id.clone(),
            current_hash: content_hash(&library_root).unwrap(),
        };
        let metadata = crate::core::metadata::SkillMetadata {
            name: "alpha".to_string(),
            description: "Demo skill".to_string(),
        };
        let staged = crate::core::local_import::staging::stage_skill(
            &repo.staging_dir(),
            &source_root,
            &metadata,
            &test_context(false),
        )
        .unwrap();
        let error = install::commit_prepared(
            &repo,
            &store,
            &staged,
            Some(source.clone()),
            authorize.then_some(&confirmation),
            &test_context(false),
            progress("installing", false),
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
        assert_eq!(
            content_hash(&library_root).unwrap(),
            confirmation.current_hash
        );
        assert_eq!(stored(&store, &local_source.id), local_source);
    }
}
