use super::common::*;
use crate::core::agents::paths as agent_paths;
use crate::core::error::ErrorCode;
use crate::core::error::Result;
use crate::core::library::common::progress;
use crate::core::library::install::{self, TakeoverOrigin};
use crate::core::local_import::staging::stage_skill;
use crate::core::metadata::SkillMetadata;
use crate::core::model::{OperationKind, SourceType};
use crate::core::operations::OperationQueue;
use crate::core::sources::common::DownloadedSkill;
use crate::core::test_support::run_job;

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
    let queue = OperationQueue::new();
    let staging = repo.staging_dir();
    let source_root = source_root.to_path_buf();
    let metadata = metadata.clone();
    run_job(&queue, OperationKind::ImportLocal, move |context| {
        stage_skill(&staging, &source_root, &metadata, &context)
    })
    .unwrap()
}

fn commit_local(
    repo: &CentralRepo,
    store: &Arc<Store>,
    downloaded: DownloadedSkill,
    source: SkillSource,
) -> Result<install::CommitOutcome> {
    let queue = OperationQueue::new();
    let job_repo = repo.clone();
    let job_store = store.clone();
    run_job(&queue, OperationKind::ImportLocal, move |context| {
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
    let queue = OperationQueue::new();
    let staging = repo.staging_dir();
    let root = source_root.clone();
    let error = run_job(&queue, OperationKind::ImportLocal, move |context| {
        stage_skill(&staging, &root, &expected("alpha"), &context)
    })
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
    let queue = OperationQueue::new();
    let job_repo = repo.clone();
    let job_store = store.clone();
    let destination = source_root.clone();
    let outcome = run_job(&queue, OperationKind::ImportLocal, move |context| {
        let staged = stage_skill(
            &job_repo.staging_dir(),
            &destination,
            &expected("alpha"),
            &context,
        )?;
        context.run_local(move |lane| {
            install::commit_takeover(
                &job_repo,
                &job_store,
                &staged,
                &origin,
                &lane,
                progress("installing", false),
            )
        })
    })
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
    let queue = OperationQueue::new();
    let job_repo = repo.clone();
    let job_store = store.clone();
    let destination = source_root.clone();
    let error = run_job(&queue, OperationKind::ImportLocal, move |context| {
        let staged = stage_skill(
            &job_repo.staging_dir(),
            &destination,
            &expected("alpha"),
            &context,
        )?;
        context.run_local(move |lane| {
            install::commit_takeover(
                &job_repo,
                &job_store,
                &staged,
                &origin,
                &lane,
                progress("installing", false),
            )
        })
    })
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
