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
fn resolved_marketplace_lineage_is_checked_before_download_and_again_before_commit() {
    let (_temp, repo, store) = setup();
    let market =
        crate::core::sources::skills_sh::marketplace_source("owner/repo", "market-name").unwrap();
    let validated =
        install::validate_install_source(&repo, &store, market.clone(), &test_context(false))
            .unwrap();
    let mut actual =
        crate::core::sources::github::input::source("owner/repo", None, "skills/actual").unwrap();
    actual.marketplace_skill_id = Some("market-name".to_string());
    let existing = add_existing(
        &repo,
        &store,
        "existing",
        actual.clone(),
        "demo",
        "original",
    );
    for source in [market, actual] {
        let error = install::validate_install_source(&repo, &store, source, &test_context(false))
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert_eq!(error.details.unwrap()["skillId"], existing.id);
    }
    let mut content = downloaded(&repo, "demo", "new");
    content.relative_root = "skills/actual".to_string();
    let error = install::commit_prepared(
        &repo,
        &store,
        &content,
        Some(validated),
        None,
        &test_context(false),
        progress("installing", false),
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(store.skill(&existing.id).unwrap(), Some(existing));
    assert!(
        fs::read_to_string(skill_path(&repo, "demo").join("SKILL.md"))
            .unwrap()
            .contains("original")
    );
}

#[test]
fn marketplace_id_does_not_alias_a_url_directory_and_explicit_refs_remain_distinct() {
    let (_temp, repo, store) = setup();
    let market =
        crate::core::sources::skills_sh::marketplace_source("owner/repo", "market-name").unwrap();
    let url =
        crate::core::sources::github::input::source("owner/repo", None, "market-name").unwrap();
    add_existing(&repo, &store, "url", url, "market-name", "url content");
    install::validate_install_source(&repo, &store, market.clone(), &test_context(false)).unwrap();
    let mut content = downloaded(&repo, "demo", "market content");
    content.relative_root = "skills/actual".to_string();
    run_install(&repo, &store, market.clone(), content).unwrap();
    for (index, reference) in ["refs/heads/main", "refs/heads/next", "refs/tags/main"]
        .iter()
        .enumerate()
    {
        let explicit = crate::core::sources::github::input::source(
            "owner/repo",
            Some(reference),
            "skills/actual",
        )
        .unwrap();
        let mut content = downloaded(&repo, "demo", &format!("explicit {index}"));
        content.relative_root = "skills/actual".to_string();
        let installed = run_install(&repo, &store, explicit, content).unwrap().skill;
        assert_eq!(
            installed.source.unwrap().git_ref.as_deref(),
            Some(*reference)
        );
    }
    assert_eq!(store.list_skills().unwrap().len(), 5);
}

#[test]
fn commit_rejects_a_source_that_claims_a_different_staged_directory() {
    let (_temp, repo, store) = setup();
    let source = crate::core::sources::github::input::source("owner/repo", None, "other").unwrap();
    let error = run_install(&repo, &store, source, downloaded(&repo, "demo", "fresh")).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(store.list_skills().unwrap().is_empty());
    assert!(!skill_path(&repo, "demo").exists());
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
fn missing_lineage_requires_deletion_before_a_fresh_install() {
    let (temp, repo, store) = setup();
    let existing = add_existing(
        &repo,
        &store,
        "existing",
        source("owner/repo"),
        "demo",
        "original",
    );
    let moved = temp.path().join("moved-skill");
    fs::rename(skill_path(&repo, "demo"), &moved).unwrap();
    let preset = store.insert_preset("Demo", "demo").unwrap();
    store.add_preset_skill(&preset.id, &existing.id).unwrap();

    let error =
        install::validate_install_source(&repo, &store, source("owner/repo"), &test_context(false))
            .unwrap_err();
    assert_eq!(error.code, ErrorCode::NotFound);
    assert_eq!(error.details.unwrap()["reason"], "library_missing");

    let error = install::commit_prepared(
        &repo,
        &store,
        &downloaded(&repo, "demo", "restored"),
        Some(source("owner/repo")),
        None,
        &test_context(false),
        progress("installing", false),
    )
    .unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "library_missing");
    assert_eq!(stored(&store, "existing"), existing);
    assert_eq!(store.preset_skill_ids(&preset.id).unwrap(), ["existing"]);
    assert!(!skill_path(&repo, "demo").exists());

    crate::core::library::manage::delete_skill(
        &repo,
        &store,
        "existing",
        false,
        &test_context(false),
    )
    .unwrap();
    assert!(store.preset_skill_ids(&preset.id).unwrap().is_empty());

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
    assert!(
        fs::read_to_string(moved.join("SKILL.md"))
            .unwrap()
            .contains("original")
    );
    assert!(store.preset_skill_ids(&preset.id).unwrap().is_empty());
}

#[test]
fn remote_sources_install_identical_content_independently_and_preserve_renames() {
    use crate::core::sources::{github, skills_sh};

    let (_temp, repo, store) = setup();
    let mut installed = Vec::new();
    for source in [
        source("market/repo"),
        github::input::source("url/repo", None, "skill").unwrap(),
        skills_sh::marketplace_source("example.com", "demo").unwrap(),
    ] {
        let outcome =
            run_install(&repo, &store, source, downloaded(&repo, "demo", "same")).unwrap();
        assert!(!outcome.reused);
        installed.push(outcome.skill);
    }
    for (skill, expected) in installed.iter().zip(["demo", "demo-2", "demo-3"]) {
        assert_eq!(skill.root_relpath, expected);
        assert_eq!(skill.baseline_hash, installed[0].baseline_hash);
        assert_eq!(
            fs::read(skill_path(&repo, expected).join("SKILL.md")).unwrap(),
            fs::read(skill_path(&repo, "demo").join("SKILL.md")).unwrap()
        );
    }

    let renamed = crate::core::library::manage::rename_skill(
        &repo,
        &store,
        &installed[0].id,
        "renamed",
        &test_context(false),
    )
    .unwrap();
    let separate = run_install(
        &repo,
        &store,
        source("another/repo"),
        downloaded(&repo, "demo", "same"),
    )
    .unwrap()
    .skill;
    assert_eq!(separate.root_relpath, "demo");
    assert_ne!(separate.id, renamed.id);
    assert_eq!(separate.baseline_hash, renamed.baseline_hash);
    assert_eq!(stored(&store, &renamed.id), renamed);
    assert_eq!(
        fs::read(skill_path(&repo, "renamed").join("SKILL.md")).unwrap(),
        fs::read(skill_path(&repo, "demo").join("SKILL.md")).unwrap()
    );
    assert_eq!(store.list_skills().unwrap().len(), 4);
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
fn cancelled_install_keeps_a_missing_lineage_record() {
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

    assert!(!skill_path(&repo, "demo").exists());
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
            None,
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
            None,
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
