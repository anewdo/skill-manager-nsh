use super::common::*;
use crate::core::agents::paths as agent_paths;
use crate::core::error::ErrorCode;
use crate::core::error::Result;
use crate::core::library::common::progress;
use crate::core::library::install::{self, TakeoverOrigin};
use crate::core::local_import::staging::stage_skill;
use crate::core::metadata::SkillMetadata;
use crate::core::model::SourceType;
use crate::core::operations::test_context;
use crate::core::sources::common::DownloadedSkill;

fn expected(name: &str) -> SkillMetadata {
    SkillMetadata {
        name: name.to_string(),
        description: "Demo skill".to_string(),
    }
}

fn folder_source(root: &std::path::Path) -> SkillSource {
    SkillSource {
        source_type: SourceType::Folder,
        source_key: format!("folder:{}", agent_paths::path_key(root)),
        marketplace_skill_id: None,
        repository: None,
        git_ref: None,
        subpath: None,
        url: None,
        path: Some(agent_paths::display(root)),
        digest: None,
    }
}

fn stage_local(
    repo: &CentralRepo,
    source_root: &std::path::Path,
    metadata: &SkillMetadata,
) -> DownloadedSkill {
    stage_skill(
        &repo.staging_dir(),
        source_root,
        metadata,
        &test_context(false),
    )
    .unwrap()
}

fn commit_local(
    repo: &CentralRepo,
    store: &Arc<Store>,
    downloaded: DownloadedSkill,
    source: SkillSource,
) -> Result<install::CommitOutcome> {
    install::commit_prepared(
        repo,
        store,
        &downloaded,
        Some(source),
        &test_context(false),
        progress("installing", false),
    )
}

#[test]
fn folder_source_imports_reuses_and_updates_with_its_recorded_path() {
    let (_temp, repo, store) = setup();
    let source_root = _temp.path().join("source/alpha");
    write_skill(&source_root, "alpha", "first body");
    let source = folder_source(&source_root);

    let first = commit_local(
        &repo,
        &store,
        stage_local(&repo, &source_root, &expected("alpha")),
        source.clone(),
    )
    .unwrap();
    assert!(!first.reused);
    assert!(!first.updated);
    let installed = stored(&store, &first.skill.id);
    assert_eq!(installed.display_name, "alpha");
    assert_eq!(
        installed.source.as_ref().unwrap().source_key,
        source.source_key
    );
    assert_eq!(installed.source.as_ref().unwrap().path, source.path);
    assert!(
        skill_path(&repo, &installed.root_relpath)
            .join("SKILL.md")
            .exists()
    );

    let same = commit_local(
        &repo,
        &store,
        stage_local(&repo, &source_root, &expected("alpha")),
        source.clone(),
    )
    .unwrap();
    assert!(same.reused);
    assert!(!same.updated);
    assert_eq!(same.skill.id, first.skill.id);

    fs::write(
        source_root.join("SKILL.md"),
        "---\nname: alpha\ndescription: Demo skill\n---\nsecond body",
    )
    .unwrap();
    let changed = commit_local(
        &repo,
        &store,
        stage_local(&repo, &source_root, &expected("alpha")),
        source,
    )
    .unwrap();
    assert!(!changed.reused);
    assert!(changed.updated);
    assert_eq!(changed.skill.id, first.skill.id);
    assert!(
        fs::read_to_string(skill_path(&repo, &changed.skill.root_relpath).join("SKILL.md"))
            .unwrap()
            .contains("second body")
    );
}

#[test]
fn staged_metadata_change_requires_a_rescan_and_local_source_is_revalidated() {
    let (_temp, repo, store) = setup();
    let source_root = _temp.path().join("source/alpha");
    write_skill(&source_root, "alpha", "body");

    fs::write(
        source_root.join("SKILL.md"),
        "---\nname: renamed\ndescription: Demo skill\n---\nbody",
    )
    .unwrap();
    let error = stage_skill(
        &repo.staging_dir(),
        &source_root,
        &expected("alpha"),
        &test_context(false),
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(
        error
            .details
            .as_ref()
            .and_then(|value| value["rescanRequired"].as_bool()),
        Some(true)
    );

    write_skill(&source_root, "alpha", "body");
    let mut wrong = folder_source(&source_root);
    wrong.source_key = "folder:C:\\somewhere\\else".to_string();
    let error = commit_local(
        &repo,
        &store,
        stage_local(&repo, &source_root, &expected("alpha")),
        wrong,
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(store.list_skills().unwrap().is_empty());
}

#[test]
fn agent_candidate_takeover_records_the_copy_without_moving_its_files() {
    let (temp, repo, store) = setup();
    let home = temp.path().join("home");
    let agent_root = agent_paths::normalize(&home.join(".claude").join("skills"));
    let source_root = agent_root.join("alpha");
    write_skill(&source_root, "alpha", "body");
    let origin = TakeoverOrigin {
        agent_key: "claude_code".to_string(),
        home: home.clone(),
        agent_root: agent_root.clone(),
        source_root: source_root.clone(),
        source_dir_name: "alpha".to_string(),
    };
    let context = test_context(false);
    let staged = stage_skill(
        &repo.staging_dir(),
        &source_root,
        &expected("alpha"),
        &context,
    )
    .unwrap();
    let outcome = install::commit_takeover(
        &repo,
        &store,
        &staged,
        &origin,
        &context,
        progress("installing", false),
    )
    .unwrap();

    assert!(!outcome.reused);
    assert!(source_root.join("SKILL.md").exists());
    assert_eq!(store.list_skills().unwrap().len(), 1);
    let pairs = store.deployment_summary().unwrap();
    assert_eq!(
        pairs,
        vec![(outcome.skill.id.clone(), "claude_code".to_string())]
    );
}

#[test]
fn takeover_refuses_when_the_agent_directory_changed() {
    let (temp, repo, store) = setup();
    let home = temp.path().join("home");
    let agent_root = agent_paths::normalize(&home.join(".claude").join("skills"));
    let source_root = agent_root.join("alpha");
    write_skill(&source_root, "alpha", "body");
    let origin = TakeoverOrigin {
        agent_key: "claude_code".to_string(),
        home: home.clone(),
        agent_root: home.join("other"),
        source_root: source_root.clone(),
        source_dir_name: "alpha".to_string(),
    };
    let context = test_context(false);
    let staged = stage_skill(
        &repo.staging_dir(),
        &source_root,
        &expected("alpha"),
        &context,
    )
    .unwrap();
    let error = install::commit_takeover(
        &repo,
        &store,
        &staged,
        &origin,
        &context,
        progress("installing", false),
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(
        error
            .details
            .as_ref()
            .and_then(|value| value["reason"].as_str()),
        Some("source_changed")
    );
    assert!(store.list_skills().unwrap().is_empty());
}

fn takeover_origin(home: &std::path::Path, source_root: &std::path::Path) -> TakeoverOrigin {
    let agent_root = agent_paths::normalize(&home.join(".claude").join("skills"));
    TakeoverOrigin {
        agent_key: "claude_code".to_string(),
        home: home.to_path_buf(),
        agent_root,
        source_root: source_root.to_path_buf(),
        source_dir_name: source_root
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
    }
}

#[test]
fn takeover_with_a_dot_git_directory_succeeds_and_keeps_source_baseline() {
    let (temp, repo, store) = setup();
    let home = temp.path().join("home");
    let source_root = home.join(".claude/skills/alpha");
    write_skill(&source_root, "alpha", "body");
    fs::create_dir_all(source_root.join(".git/refs/heads")).unwrap();
    fs::write(source_root.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
    fs::write(
        source_root.join(".git/refs/heads/main"),
        b"0123456789abcdef0123456789abcdef01234567\n",
    )
    .unwrap();

    let origin = takeover_origin(&home, &source_root);
    let context = test_context(false);
    let staged = stage_local(&repo, &source_root, &expected("alpha"));
    assert_eq!(
        staged.source_baseline.as_deref(),
        Some(
            crate::core::deploy::baseline::compute(&source_root)
                .unwrap()
                .as_str()
        )
    );

    let outcome = install::commit_takeover(
        &repo,
        &store,
        &staged,
        &origin,
        &context,
        progress("installing", false),
    )
    .unwrap();

    assert!(!outcome.reused);
    assert!(outcome.copy_failures.is_empty());
    assert!(source_root.join(".git/HEAD").is_file());
    let records = store
        .deployment_records_for_skill(&outcome.skill.id)
        .unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(
        records[0].deployed_hash.as_deref(),
        Some(
            crate::core::deploy::baseline::compute(&source_root)
                .unwrap()
                .as_str()
        )
    );
    crate::core::deploy::service::ensure_copies_unmodified(&store, &outcome.skill.id).unwrap();
    drop(staged);
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn takeover_detects_source_changes_inside_dot_git_between_stage_and_commit() {
    let (temp, repo, store) = setup();
    let home = temp.path().join("home");
    let source_root = home.join(".claude/skills/alpha");
    write_skill(&source_root, "alpha", "body");
    fs::create_dir_all(source_root.join(".git")).unwrap();
    fs::write(source_root.join(".git/HEAD"), b"one\n").unwrap();

    let origin = takeover_origin(&home, &source_root);
    let context = test_context(false);
    let staged = stage_local(&repo, &source_root, &expected("alpha"));
    fs::write(source_root.join(".git/HEAD"), b"two\n").unwrap();

    let error = install::commit_takeover(
        &repo,
        &store,
        &staged,
        &origin,
        &context,
        progress("installing", false),
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(
        error
            .details
            .as_ref()
            .and_then(|value| value["reason"].as_str()),
        Some("source_changed")
    );
    assert!(store.list_skills().unwrap().is_empty());
    drop(staged);
    assert!(staging_entries(&repo).is_empty());
}

#[test]
fn stage_skill_rejects_links_explicitly_and_leaves_staging_empty() {
    let (temp, repo, _store) = setup();
    let source_root = temp.path().join("source/alpha");
    write_skill(&source_root, "alpha", "body");
    let outside = temp.path().join("outside");
    write_skill(&outside, "linked", "linked");
    directory_link(&outside, &source_root.join("nested-link")).unwrap();

    let error = stage_skill(
        &repo.staging_dir(),
        &source_root,
        &expected("alpha"),
        &test_context(false),
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::UnsafePath);
    assert!(staging_entries(&repo).is_empty());
}

struct CancelAfterChecks {
    remaining: std::sync::atomic::AtomicUsize,
}

impl crate::core::sources::common::DownloadObserver for CancelAfterChecks {
    fn check_cancelled(&self) -> crate::core::error::Result<()> {
        let previous = self
            .remaining
            .try_update(
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
                |value| value.checked_sub(1),
            )
            .map_err(|_| {
                crate::core::error::AppError::new(ErrorCode::Cancelled, "cancelled by observer")
            })?;
        if previous <= 1 {
            return Err(crate::core::error::AppError::new(
                ErrorCode::Cancelled,
                "cancelled by observer",
            ));
        }
        Ok(())
    }

    fn report(
        &self,
        _progress: crate::core::sources::common::DownloadProgress,
    ) -> crate::core::error::Result<()> {
        Ok(())
    }
}

#[test]
fn stage_skill_failure_or_cancellation_leaves_staging_empty() {
    let (temp, repo, _store) = setup();
    let source_root = temp.path().join("source/alpha");
    write_skill(&source_root, "alpha", "body");
    for index in 0..16 {
        fs::write(
            source_root.join(format!("file-{index}.txt")),
            vec![b'x'; 4096],
        )
        .unwrap();
    }

    let cancelled = stage_skill(
        &repo.staging_dir(),
        &source_root,
        &expected("alpha"),
        &test_context(true),
    )
    .unwrap_err();
    assert_eq!(cancelled.code, ErrorCode::Cancelled);
    assert!(staging_entries(&repo).is_empty());

    let mid_cancel = CancelAfterChecks {
        remaining: std::sync::atomic::AtomicUsize::new(6),
    };
    let cancelled = stage_skill(
        &repo.staging_dir(),
        &source_root,
        &expected("alpha"),
        &mid_cancel,
    )
    .unwrap_err();
    assert_eq!(cancelled.code, ErrorCode::Cancelled);
    assert!(staging_entries(&repo).is_empty());

    write_skill(&source_root, "renamed", "other metadata");
    let mismatch = stage_skill(
        &repo.staging_dir(),
        &source_root,
        &expected("alpha"),
        &test_context(false),
    )
    .unwrap_err();
    assert_eq!(mismatch.code, ErrorCode::Conflict);
    assert!(staging_entries(&repo).is_empty());
}
