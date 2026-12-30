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
    confirmed_local: Option<&install::LocalReimportConfirmation>,
) -> Result<install::CommitOutcome> {
    install::commit_prepared(
        repo,
        store,
        &downloaded,
        Some(source),
        confirmed_local,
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
        None,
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
        None,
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
        None,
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
fn folder_reimport_preserves_unconfirmed_library_changes() {
    let (temp, repo, store) = setup();
    let source_root = temp.path().join("source/alpha");
    let source = folder_source(&source_root);
    let skill = add_existing(&repo, &store, "existing", source.clone(), "alpha", "first");
    let library_root = skill_path(&repo, &skill.root_relpath);
    write_skill(&library_root, "alpha", "library edit");
    let library_content = fs::read_to_string(library_root.join("SKILL.md")).unwrap();
    let current_hash = content_hash(&library_root).unwrap();

    for source_body in ["first", "source update", "library edit"] {
        write_skill(&source_root, "alpha", source_body);
        let error = commit_local(
            &repo,
            &store,
            stage_local(&repo, &source_root, &expected("alpha")),
            source.clone(),
            None,
        )
        .unwrap_err();

        assert_eq!(error.code, ErrorCode::LocalModified);
        assert_eq!(error.details.as_ref().unwrap()["skillId"], skill.id);
        assert_eq!(error.details.as_ref().unwrap()["displayName"], "alpha");
        assert_eq!(
            fs::read_to_string(library_root.join("SKILL.md")).unwrap(),
            library_content
        );
        let current = stored(&store, &skill.id);
        assert_eq!(current.baseline_hash, skill.baseline_hash);
        assert_eq!(current.source, skill.source);
        assert_eq!(current.current_hash.as_deref(), Some(current_hash.as_str()));
        assert_eq!(current.local_state, LocalState::Modified);
        assert!(staging_entries(&repo).is_empty());
    }
}

#[test]
fn zip_reimport_requires_confirmation_for_the_current_skill_and_content() {
    let (temp, repo, store) = setup();
    let source = SkillSource::zip(&temp.path().join("skills.zip"), "alpha");
    let skill = add_existing(&repo, &store, "existing", source.clone(), "alpha", "first");
    let library_root = skill_path(&repo, &skill.root_relpath);
    write_skill(&library_root, "alpha", "confirmed edit");
    let stale = install::LocalReimportConfirmation {
        skill_id: skill.id.clone(),
        current_hash: content_hash(&library_root).unwrap(),
    };
    write_skill(&library_root, "alpha", "later edit");
    let confirmed = install::LocalReimportConfirmation {
        skill_id: skill.id.clone(),
        current_hash: content_hash(&library_root).unwrap(),
    };
    let other_skill = install::LocalReimportConfirmation {
        skill_id: "another-skill".to_string(),
        current_hash: confirmed.current_hash.clone(),
    };

    for confirmation in [None, Some(&stale), Some(&other_skill)] {
        let error = commit_local(
            &repo,
            &store,
            downloaded(&repo, "alpha", "source update"),
            source.clone(),
            confirmation,
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::LocalModified);
        assert_eq!(content_hash(&library_root).unwrap(), confirmed.current_hash);
        assert_eq!(stored(&store, &skill.id).baseline_hash, skill.baseline_hash);
    }

    let outcome = commit_local(
        &repo,
        &store,
        downloaded(&repo, "alpha", "source update"),
        source,
        Some(&confirmed),
    )
    .unwrap();
    assert!(outcome.updated);
    assert!(!outcome.reused);
    assert!(outcome.copy_failures.is_empty());
    assert_eq!(outcome.skill.id, skill.id);
    let updated = stored(&store, &skill.id);
    assert_eq!(updated.local_state, LocalState::Clean);
    assert_eq!(updated.baseline_hash, updated.current_hash);
    assert_eq!(
        updated.current_hash,
        Some(content_hash(&library_root).unwrap())
    );
    assert!(
        fs::read_to_string(library_root.join("SKILL.md"))
            .unwrap()
            .contains("source update")
    );
    assert!(staging_entries(&repo).is_empty());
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
        None,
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

#[test]
fn takeover_respects_pending_protection_from_another_member_of_the_directory() {
    use crate::core::model::{AgentRecord, DeployMode, PendingDeployment, PendingOperation};

    let (temp, repo, store) = setup();
    let home = temp.path().join("home");
    let agent_root = home.join(".claude/skills");
    let source_root = agent_root.join("alpha");
    write_skill(&source_root, "alpha", "body");
    store
        .insert_agent(&AgentRecord {
            key: "custom_other".to_owned(),
            display_name: "Other".to_owned(),
            global_skills_path: agent_paths::display(&agent_root),
            project_skills_path: None,
        })
        .unwrap();
    let target = store.target_for_root(&agent_root).unwrap().unwrap();
    store
        .insert_pending(&PendingDeployment {
            id: "shared-takeover-pending".to_owned(),
            operation: PendingOperation::Add,
            agent_key: "custom_other".to_owned(),
            target_id: target.id.clone(),
            skill_id: "unfinished".to_owned(),
            dir_name: "unfinished".to_owned(),
            mode: DeployMode::Copy,
            final_path: agent_paths::display(&agent_root.join("unfinished")),
            backup_path: None,
            recovery_failed: true,
            created_at: 1,
        })
        .unwrap();
    let staged = stage_local(&repo, &source_root, &expected("alpha"));
    let origin = takeover_origin(&home, &source_root);
    let before = fs::read(source_root.join("SKILL.md")).unwrap();
    let error = install::commit_takeover(
        &repo,
        &store,
        &staged,
        &origin,
        &test_context(false),
        progress("installing", false),
    )
    .unwrap_err();
    assert_eq!(
        error.details.as_ref().unwrap()["reason"],
        "deployment_paused"
    );
    assert_eq!(
        store.target_agents(&target.id).unwrap(),
        ["claude_code", "custom_other"]
    );
    assert_eq!(fs::read(source_root.join("SKILL.md")).unwrap(), before);
    assert!(store.list_skills().unwrap().is_empty());
    assert!(
        store
            .deployment_records_for_target(&target.id)
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.pending_deployments().unwrap().len(), 1);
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
