use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

use chrono::Utc;
use nsh_core::prelude::JsObject;
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::common::{
    cleanup_parent_directories, create_parent_directories, deployed_error, ensure_target_missing,
    last_component, local_modified_error, target_conflict,
};
use super::inspect::inspect_local;
use crate::core::agents::common::is_link;
use crate::core::agents::paths as agent_paths;
use crate::core::central_repo::CentralRepo;
use crate::core::content_identity::{content_hash, files_identical};
use crate::core::deploy::baseline;
use crate::core::deploy::common::{BACKUP_PREFIX, STAGING_PREFIX};
use crate::core::deploy::service::{
    self as deploy_service, CopySyncFailure, ensure_copies_unmodified, refresh_copies,
};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{
    DeployMode, DeployScope, DeploymentRecord, InstalledSkill, LocalState, OperationProgress,
    SkillSource, SourceType, UpdateState,
};
use crate::core::naming::{allocate_name, root_key};
use crate::core::operations::OperationContext;
use crate::core::sources::common::{DownloadedSkill, canonical_source};
use crate::core::sources::github::common::GitVerification;
use crate::core::store::Store;

/// The Agent source directory one Agent-scan candidate is taken over from.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct TakeoverOrigin {
    pub(crate) agent_key: String,
    pub(crate) home: PathBuf,
    pub(crate) agent_root: PathBuf,
    pub(crate) source_root: PathBuf,
    pub(crate) source_dir_name: String,
}

#[derive(Debug, Serialize, JsObject)]
pub struct CommitOutcome {
    pub skill: InstalledSkill,
    pub reused: bool,
    pub updated: bool,
    #[prop(nullable)]
    pub unmanaged_copy: Option<String>,
    pub copy_failures: Vec<CopySyncFailure>,
}

#[derive(Debug, JsObject)]
pub struct LocalReimportConfirmation {
    pub skill_id: String,
    pub current_hash: String,
}

/// Canonicalizes an install source and rejects live duplicates before any
/// download starts. Read-only: stale records are cleared at commit time.
pub(crate) fn validate_install_source(
    repo: &CentralRepo,
    store: &Store,
    source: SkillSource,
    context: &OperationContext,
) -> Result<SkillSource> {
    context.check_cancelled()?;
    let source = canonical_source(source)?;
    if let Some(skill) = store.skill_by_source(&source.source_key)? {
        let path = repo.skill_path(&skill.root_relpath)?;
        match fs::symlink_metadata(&path) {
            Ok(_) => {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "this source is already installed; use update instead",
                )
                .with_details(serde_json::json!({ "skillId": skill.id })));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(source)
}

fn normalize_commit_source(
    source: SkillSource,
    downloaded: &DownloadedSkill,
) -> Result<SkillSource> {
    if !source.is_remote() {
        return validate_local_source(source);
    }
    let source = canonical_source(source)?;
    if source.source_type == SourceType::GitHub && source.git_ref.is_none() {
        let mut resolved = crate::core::sources::github::input::source(
            source.repository.as_deref().unwrap(),
            None,
            if downloaded.relative_root == "." {
                ""
            } else {
                &downloaded.relative_root
            },
        )?;
        resolved.marketplace_skill_id = source.marketplace_skill_id;
        return Ok(resolved);
    }
    Ok(source)
}

fn validate_local_source(source: SkillSource) -> Result<SkillSource> {
    let invalid = || AppError::invalid_input("local import source does not match its path");
    let path = source.path.as_deref().ok_or_else(invalid)?;
    let path_ref = Path::new(path);
    if !path_ref.is_absolute() {
        return Err(invalid());
    }
    let canonical = match source.source_type {
        SourceType::Folder if source.subpath.is_none() => SkillSource::folder(path_ref),
        SourceType::Zip => match source.subpath.as_deref() {
            Some(subpath) => SkillSource::zip(path_ref, subpath),
            None => return Err(invalid()),
        },
        SourceType::Folder | SourceType::GitHub | SourceType::WellKnown => return Err(invalid()),
    };
    if source.source_key != canonical.source_key {
        return Err(invalid());
    }
    Ok(source)
}

pub(crate) fn commit_prepared(
    repo: &CentralRepo,
    store: &Store,
    downloaded: &DownloadedSkill,
    source: Option<SkillSource>,
    confirmed_local: Option<&LocalReimportConfirmation>,
    context: &OperationContext,
    commit_progress: OperationProgress,
) -> Result<CommitOutcome> {
    context.check_cancelled()?;
    let source = match source {
        Some(source) => {
            let source = normalize_commit_source(source, downloaded)?;
            if source.is_remote() {
                clear_missing_lineage(repo, store, &source, context)?;
            }
            Some(source)
        }
        None => None,
    };
    let hash = content_hash(&downloaded.skill_root)?;

    let mut existing = store.list_skills()?;
    if let Some(source) = &source {
        reject_existing_lineage(&existing, source)?;
    }

    let skill_name = downloaded.metadata.name.clone();
    let source = source.map(|mut source| {
        source.digest = downloaded.digest.clone();
        source
    });
    if let Some(local) = source.as_ref().filter(|source| !source.is_remote())
        && let Some(existing_skill) = existing.iter().find(|skill| {
            skill
                .source
                .as_ref()
                .is_some_and(|installed| installed.source_key == local.source_key)
        })
    {
        let inspection = inspect_local(repo, existing_skill)?;
        let current_hash = inspection
            .summary
            .as_ref()
            .map(|summary| summary.hash.as_str());
        if inspection.state == LocalState::Modified
            && !confirmed_local.is_some_and(|confirmation| {
                confirmation.skill_id == existing_skill.id
                    && Some(confirmation.current_hash.as_str()) == current_hash
            })
        {
            context.check_cancelled()?;
            store.update_local_state(
                &existing_skill.id,
                current_hash,
                LocalState::Modified,
                Utc::now().timestamp_millis(),
            )?;
            context.library_changed();
            return Err(local_modified_error(
                existing_skill,
                "local changes must be confirmed before reimporting this skill",
            ));
        }
        let identical =
            inspection.state == LocalState::Clean && current_hash == Some(hash.as_str());
        if identical {
            context.check_cancelled()?;
            ensure_copies_unmodified(store, &existing_skill.id)?;
            let copy_failures = refresh_copies(store, repo, existing_skill, context)?;
            return Ok(CommitOutcome {
                skill: existing_skill.clone(),
                reused: true,
                updated: false,
                unmanaged_copy: None,
                copy_failures,
            });
        }
        return update_local_skill(LocalReimport {
            repo,
            store,
            downloaded,
            existing: existing_skill,
            source: local,
            hash: &hash,
            context,
            commit_progress,
        });
    }
    if let Some(mut skill) = find_identical(repo, &existing, &downloaded.skill_root, &hash)? {
        context.check_cancelled()?;
        if let Some(local) = source.as_ref().filter(|source| !source.is_remote())
            && skill.source.is_none()
        {
            let updated_at = Utc::now().timestamp_millis();
            store.update_skill_source(&skill.id, Some(local), updated_at)?;
            skill.source = Some(local.clone());
            skill.updated_at = updated_at;
            context.library_changed();
        }
        return Ok(CommitOutcome {
            skill,
            reused: true,
            updated: false,
            unmanaged_copy: None,
            copy_failures: Vec::new(),
        });
    }
    let (unmanaged_copy, occupied) = inspect_library_roots(repo, &existing, &skill_name)?;

    let relative_root = allocate_name(&skill_name, &occupied)?;
    context.progress(commit_progress)?;

    existing = store.list_skills()?;
    if let Some(source) = &source {
        reject_existing_lineage(&existing, source)?;
    }
    let final_root_key = root_key(&relative_root);
    if existing
        .iter()
        .any(|skill| skill.root_key == final_root_key)
    {
        return Err(target_conflict(&relative_root));
    }

    let target = repo.skill_path(&relative_root)?;
    ensure_target_missing(&target, &relative_root)?;
    let created_parents = create_parent_directories(&target)?;
    if let Err(error) = repo
        .skill_path(&relative_root)
        .and_then(|_| ensure_target_missing(&target, &relative_root))
    {
        cleanup_parent_directories(&created_parents);
        return Err(error);
    }
    if let Err(error) = fs::rename(&downloaded.skill_root, &target) {
        cleanup_parent_directories(&created_parents);
        return Err(error.into());
    }

    let now = Utc::now().timestamp_millis();
    let skill = InstalledSkill {
        id: Uuid::new_v4().to_string(),
        display_name: last_component(&relative_root).to_owned(),
        root_relpath: relative_root,
        root_key: final_root_key,
        source,
        installed_revision: downloaded.revision.clone(),
        remote_revision: None,
        baseline_hash: Some(hash.clone()),
        current_hash: Some(hash),
        local_state: LocalState::Clean,
        update_state: UpdateState::Unknown,
        update_checked_at: None,
        created_at: now,
        updated_at: now,
        last_error: None,
    };
    let verification =
        GitVerification::from_download(&skill, downloaded, skill.baseline_hash.as_deref().unwrap());
    if let Err(error) = store.insert_verified_skill(&skill, verification.as_ref()) {
        if let Err(rollback_error) = fs::rename(&target, &downloaded.skill_root) {
            return Err(AppError::internal(format!(
                "database insert failed ({error}); skill rollback failed ({rollback_error}); new files remain at {}",
                target.display()
            )));
        }
        cleanup_parent_directories(&created_parents);
        return Err(error);
    }

    context.library_changed();
    Ok(CommitOutcome {
        skill,
        reused: false,
        updated: false,
        unmanaged_copy,
        copy_failures: Vec::new(),
    })
}

struct LocalReimport<'a> {
    repo: &'a CentralRepo,
    store: &'a Store,
    downloaded: &'a DownloadedSkill,
    existing: &'a InstalledSkill,
    source: &'a SkillSource,
    hash: &'a str,
    context: &'a OperationContext,
    commit_progress: OperationProgress,
}

fn update_local_skill(reimport: LocalReimport<'_>) -> Result<CommitOutcome> {
    let LocalReimport {
        repo,
        store,
        downloaded,
        existing,
        source,
        hash,
        context,
        commit_progress,
    } = reimport;
    context.check_cancelled()?;
    ensure_copies_unmodified(store, &existing.id)?;
    context.progress(commit_progress)?;
    let target = repo.skill_path(&existing.root_relpath)?;
    let created_parents = create_parent_directories(&target)?;
    let backup_relpath = format!("local-reimport-{}", Uuid::new_v4());
    let backup_path = repo.staging_path(&backup_relpath)?;
    let backup = match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => {
            ensure_target_missing(&backup_path, &backup_relpath)?;
            if let Err(error) = fs::rename(&target, &backup_path) {
                cleanup_parent_directories(&created_parents);
                return Err(error.into());
            }
            Some(backup_path)
        }
        Ok(_) => {
            cleanup_parent_directories(&created_parents);
            return Err(AppError::unsafe_path(
                "library skill path is not a real directory",
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            cleanup_parent_directories(&created_parents);
            return Err(error.into());
        }
    };

    if let Err(error) = fs::rename(&downloaded.skill_root, &target) {
        let restored = match &backup {
            Some(backup_path) => fs::rename(backup_path, &target).map_err(|rollback| {
                AppError::internal(format!(
                    "placing reimported files failed ({error}); restoring the previous files also failed ({rollback}); original files remain at {}",
                    backup_path.display()
                ))
            }),
            None => Ok(()),
        };
        cleanup_parent_directories(&created_parents);
        restored?;
        return Err(error.into());
    }

    let now = Utc::now().timestamp_millis();
    if let Err(error) = store.update_skill_local_reimport(
        &existing.id,
        source,
        downloaded.revision.as_deref(),
        hash,
        now,
    ) {
        let moved_new = fs::rename(&target, &downloaded.skill_root);
        let restored = match &backup {
            Some(backup_path) => fs::rename(backup_path, &target),
            None => Ok(()),
        };
        if moved_new.is_err() || restored.is_err() {
            return Err(AppError::internal(format!(
                "database update failed ({error}); restoring the previous skill failed; files remain at {}",
                target.display()
            )));
        }
        cleanup_parent_directories(&created_parents);
        return Err(error);
    }

    if let Some(backup_path) = backup {
        let _ = fs::remove_dir_all(&backup_path);
    }
    let skill = InstalledSkill {
        source: Some(source.clone()),
        installed_revision: downloaded.revision.clone(),
        remote_revision: None,
        baseline_hash: Some(hash.to_string()),
        current_hash: Some(hash.to_string()),
        local_state: LocalState::Clean,
        update_state: UpdateState::Unknown,
        update_checked_at: None,
        updated_at: now,
        last_error: None,
        ..existing.clone()
    };
    context.library_changed();
    let copy_failures = refresh_copies(store, repo, &skill, context)?;
    Ok(CommitOutcome {
        skill,
        reused: false,
        updated: true,
        unmanaged_copy: None,
        copy_failures,
    })
}

/// Reports the first unmanaged same-named library directory and every occupied
/// name so new installs get a free suffix.
fn inspect_library_roots(
    repo: &CentralRepo,
    existing: &[InstalledSkill],
    skill_name: &str,
) -> Result<(Option<String>, BTreeSet<String>)> {
    let managed = existing
        .iter()
        .map(|skill| skill.root_key.clone())
        .collect::<BTreeSet<_>>();
    let mut occupied = managed.clone();
    let mut unmanaged = Vec::new();
    let entries = match fs::read_dir(repo.skills_root()) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok((None, occupied));
        }
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let key = root_key(&name);
        occupied.insert(key.clone());
        if managed.contains(&key) || !is_skill_name_variant(&key, skill_name) {
            continue;
        }
        let file_type = entry.file_type()?;
        if !file_type.is_dir() || file_type.is_symlink() {
            continue;
        }
        unmanaged.push(name);
    }
    unmanaged.sort();
    Ok((unmanaged.into_iter().next(), occupied))
}

/// Whether `candidate` is the skill name or one of its numeric suffixes.
fn is_skill_name_variant(candidate: &str, skill_name: &str) -> bool {
    let base = root_key(skill_name);
    if candidate == base {
        return true;
    }
    candidate
        .strip_prefix(&format!("{base}-"))
        .is_some_and(|suffix| {
            !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
        })
}

/// A recorded lineage whose files disappeared is reinstalled from scratch: the
/// stale record is dropped inside one database transaction before the new
/// insert, and only while the write lock and an uncancelled commit are active.
fn clear_missing_lineage(
    repo: &CentralRepo,
    store: &Store,
    source: &SkillSource,
    context: &OperationContext,
) -> Result<()> {
    context.check_cancelled()?;
    let Some(skill) = store.skill_by_source(&source.source_key)? else {
        return Ok(());
    };
    let path = repo.skill_path(&skill.root_relpath)?;
    match fs::symlink_metadata(&path) {
        Ok(_) => {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "this source is already installed; use update instead",
            )
            .with_details(serde_json::json!({ "skillId": skill.id })));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    if store.skill_is_deployed(&skill.id)? {
        return Err(deployed_error(&skill.id, &skill.display_name));
    }
    context.check_cancelled()?;
    if !store.delete_stale_skill_record(&skill.id, skill.updated_at)? {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "skill record changed while installing; retry",
        )
        .with_details(serde_json::json!({ "skillId": skill.id })));
    }
    context.library_changed();
    Ok(())
}

fn reject_existing_lineage(existing: &[InstalledSkill], source: &SkillSource) -> Result<()> {
    if !source.is_remote() {
        return Ok(());
    }
    if let Some(skill) = existing.iter().find(|skill| {
        skill
            .source
            .as_ref()
            .is_some_and(|installed| installed.source_key == source.source_key)
    }) {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "this source is already installed; use update instead",
        )
        .with_details(serde_json::json!({ "skillId": skill.id })));
    }
    Ok(())
}

fn find_identical(
    repo: &CentralRepo,
    existing: &[InstalledSkill],
    downloaded_root: &Path,
    hash: &str,
) -> Result<Option<InstalledSkill>> {
    for skill in existing
        .iter()
        .filter(|skill| skill.baseline_hash.as_deref() == Some(hash))
    {
        let path = repo.skill_path(&skill.root_relpath)?;
        match fs::symlink_metadata(&path) {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        }
        if files_identical(downloaded_root, &path)? {
            return Ok(Some(skill.clone()));
        }
    }
    Ok(None)
}

enum LibraryPlan {
    Reuse {
        skill: InstalledSkill,
    },
    New {
        skill: InstalledSkill,
        library_path: PathBuf,
    },
}

impl LibraryPlan {
    fn skill(&self) -> &InstalledSkill {
        match self {
            Self::Reuse { skill } | Self::New { skill, .. } => skill,
        }
    }

    fn inserts_record(&self) -> bool {
        !matches!(self, Self::Reuse { .. })
    }
}

fn takeover_source_changed(origin: &TakeoverOrigin, message: &str) -> AppError {
    AppError::new(ErrorCode::Conflict, message).with_details(json!({
        "reason": "source_changed",
        "agent": origin.agent_key,
        "path": agent_paths::display(&origin.source_root),
        "rescanRequired": true,
    }))
}

fn valid_takeover_dir_name(name: &str) -> bool {
    let mut components = Path::new(name).components();
    matches!(
        (components.next(), components.next()),
        (Some(Component::Normal(_)), None)
    ) && !name.starts_with(BACKUP_PREFIX)
        && !name.starts_with(STAGING_PREFIX)
}

fn new_installed_skill(
    downloaded: &DownloadedSkill,
    relative_root: String,
    display_root_key: String,
    source: Option<SkillSource>,
    hash: &str,
) -> InstalledSkill {
    let now = Utc::now().timestamp_millis();
    InstalledSkill {
        id: Uuid::new_v4().to_string(),
        display_name: last_component(&relative_root).to_owned(),
        root_relpath: relative_root,
        root_key: display_root_key,
        source,
        installed_revision: downloaded.revision.clone(),
        remote_revision: None,
        baseline_hash: Some(hash.to_string()),
        current_hash: Some(hash.to_string()),
        local_state: LocalState::Clean,
        update_state: UpdateState::Unknown,
        update_checked_at: None,
        created_at: now,
        updated_at: now,
        last_error: None,
    }
}

/// Takes an Agent-scanned Skill into the library and replaces its source
/// directory with a deployment in the same local commit.
pub(crate) fn commit_takeover(
    repo: &CentralRepo,
    store: &Store,
    downloaded: &DownloadedSkill,
    origin: &TakeoverOrigin,
    context: &OperationContext,
    commit_progress: OperationProgress,
) -> Result<CommitOutcome> {
    context.check_cancelled()?;

    // Everything the scan saw is checked again before any write.
    let agent = crate::core::agents::service::resolve(store, &origin.agent_key, &origin.home)?;
    let root = agent_paths::normalize(&agent.skills_path);
    if !agent_paths::same_path(&root, &origin.agent_root) {
        return Err(takeover_source_changed(
            origin,
            "the agent skills directory changed; rescan and select again",
        ));
    }
    if !valid_takeover_dir_name(&origin.source_dir_name) {
        return Err(takeover_source_changed(
            origin,
            "the source directory name is not valid",
        ));
    }
    let source_root = root.join(&origin.source_dir_name);
    if !agent_paths::same_path(&source_root, &origin.source_root) {
        return Err(takeover_source_changed(
            origin,
            "the source directory changed; rescan and select again",
        ));
    }
    let inspection = deploy_service::inspect_pending(store, repo, &origin.agent_key)?;
    if inspection.paused {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "this agent is paused until its unfinished deployment is checked",
        )
        .with_details(json!({
            "reason": "deployment_paused",
            "agent": origin.agent_key,
            "notes": inspection.notes,
        })));
    }
    let metadata = fs::symlink_metadata(&source_root)
        .map_err(|_| takeover_source_changed(origin, "the source directory is missing"))?;
    if is_link(&metadata) || !metadata.is_dir() {
        return Err(takeover_source_changed(
            origin,
            "the source directory is not a real directory",
        ));
    }
    baseline::compute(&downloaded.skill_root).map_err(|error| {
        takeover_source_changed(origin, &format!("the staged skill is unreadable: {error}"))
    })?;
    // Compare the raw source directory baseline captured at staging time with
    // the source directory right now, so `.git` or other skipped entries never
    // cause a false mismatch against the filtered staged tree.
    let source_baseline = baseline::compute(&source_root).map_err(|error| {
        takeover_source_changed(
            origin,
            &format!("the source directory cannot be checked: {error}"),
        )
    })?;
    if downloaded.source_baseline.as_deref() != Some(source_baseline.as_str()) {
        return Err(takeover_source_changed(
            origin,
            "the source directory changed; rescan and select again",
        ));
    }

    let hash = content_hash(&downloaded.skill_root)?;
    let skill_name = downloaded.metadata.name.clone();
    let existing = store.list_skills()?;
    let (unmanaged_copy, occupied) = inspect_library_roots(repo, &existing, &skill_name)?;
    let plan = if let Some(skill) = find_identical(repo, &existing, &downloaded.skill_root, &hash)?
    {
        let library_path = repo.skill_path(&skill.root_relpath)?;
        deploy_service::validate_source(&library_path)?;
        LibraryPlan::Reuse { skill }
    } else {
        let relative_root = allocate_name(&skill_name, &occupied)?;
        let final_root_key = root_key(&relative_root);
        if existing
            .iter()
            .any(|skill| skill.root_key == final_root_key)
        {
            return Err(target_conflict(&relative_root));
        }
        let library_path = repo.skill_path(&relative_root)?;
        ensure_target_missing(&library_path, &relative_root)?;
        let skill = new_installed_skill(downloaded, relative_root, final_root_key, None, &hash);
        LibraryPlan::New {
            skill,
            library_path,
        }
    };

    let dir_name = origin.source_dir_name.as_str();
    let dir_key = agent_paths::name_key(dir_name);
    let final_path = root.join(dir_name);
    if let Some(target) = deploy_service::target_for_root(store, &root)?
        && let Some(other) = store
            .deployment_records_for_target(&target.id)?
            .into_iter()
            .find(|record| record.dir_key == dir_key || record.skill_id == plan.skill().id)
    {
        return Err(deploy_service::refusal(
            "name_taken",
            Some(&final_path),
            &origin.agent_key,
            &plan.skill().id,
            DeployMode::Copy,
            None,
            format!(
                "this agent already has a deployment record for {dir_name} ({})",
                other.skill_id
            ),
        ));
    }

    context.progress(commit_progress)?;
    deploy_service::ensure_root(&root)?;
    let target = store.ensure_target(&origin.agent_key, &root, DeployScope::Global, None)?;
    let created_parents = match &plan {
        LibraryPlan::New {
            skill,
            library_path,
        } => {
            let created_parents = create_parent_directories(library_path)?;
            if let Err(error) = ensure_target_missing(library_path, &skill.root_relpath) {
                cleanup_parent_directories(&created_parents);
                return Err(error);
            }
            if let Err(error) = fs::rename(&downloaded.skill_root, library_path) {
                cleanup_parent_directories(&created_parents);
                return Err(error.into());
            }
            created_parents
        }
        LibraryPlan::Reuse { .. } => Vec::new(),
    };

    let record = DeploymentRecord {
        target_id: target.id.clone(),
        target_root: target.root_path.clone(),
        skill_id: plan.skill().id.clone(),
        dir_name: dir_name.to_owned(),
        dir_key,
        mode: DeployMode::Copy,
        deployed_hash: Some(source_baseline),
    };
    let verification = if plan.inserts_record() {
        GitVerification::from_download(
            plan.skill(),
            downloaded,
            plan.skill().baseline_hash.as_deref().unwrap(),
        )
    } else {
        None
    };
    let skill_insert: Option<(&InstalledSkill, Option<&GitVerification>)> = if plan.inserts_record()
    {
        Some((plan.skill(), verification.as_ref()))
    } else {
        None
    };
    if let Err(error) = store.commit_takeover(skill_insert, &record) {
        if let LibraryPlan::New { library_path, .. } = &plan {
            let moved_new = fs::rename(library_path, &downloaded.skill_root);
            if moved_new.is_err() {
                return Err(AppError::internal(format!(
                    "database insert failed ({error}); restoring the library files failed; new files remain at {}",
                    library_path.display()
                )));
            }
            cleanup_parent_directories(&created_parents);
        }
        return Err(error);
    }

    if plan.inserts_record() {
        context.library_changed();
    }
    context.deployment_changed();
    let (skill, reused) = match plan {
        LibraryPlan::Reuse { skill } => (skill, true),
        LibraryPlan::New { skill, .. } => (skill, false),
    };
    Ok(CommitOutcome {
        skill,
        reused,
        updated: false,
        unmanaged_copy,
        copy_failures: Vec::new(),
    })
}
