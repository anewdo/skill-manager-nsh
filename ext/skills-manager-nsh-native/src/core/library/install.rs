use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

use chrono::Utc;
use nsh_core::prelude::JsObject;
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::common::{
    cleanup_parent_directories, create_parent_directories, ensure_target_missing, last_component,
    local_modified_error, missing_library_error, target_conflict,
};
use super::inspect::inspect_local;
use super::replace::replace_skill_files;
use crate::core::agents::common::is_link;
use crate::core::agents::paths as agent_paths;
use crate::core::central_repo::CentralRepo;
use crate::core::content_identity::content_baselines;
use crate::core::deploy::baseline;
use crate::core::deploy::common::{BACKUP_PREFIX, STAGING_PREFIX};
use crate::core::deploy::refresh::{CopySyncFailure, ensure_copies_unmodified, refresh_copies};
use crate::core::deploy::service as deploy_service;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{
    DeployMode, DeployScope, DeploymentRecord, InstalledSkill, LocalState, OperationProgress,
    SkillSource, SourceType, UpdateState,
};
use crate::core::naming::{allocate_name, root_key};
use crate::core::operations::OperationContext;
use crate::core::sources::common::{
    DownloadedSkill, canonical_source, downloaded_source, same_source,
};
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

/// Canonicalizes an install source and rejects recorded duplicates before download.
pub(crate) fn validate_install_source(
    repo: &CentralRepo,
    store: &Store,
    source: SkillSource,
    context: &OperationContext,
) -> Result<SkillSource> {
    context.check_cancelled()?;
    let source = canonical_source(source)?;
    reject_existing_lineage(repo, &store.list_skills()?, &source)?;
    Ok(source)
}

fn normalize_commit_source(
    source: SkillSource,
    downloaded: &DownloadedSkill,
) -> Result<SkillSource> {
    if !source.is_remote() {
        return validate_local_source(source);
    }
    downloaded_source(canonical_source(source)?, downloaded)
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
    let source = source
        .map(|source| normalize_commit_source(source, downloaded))
        .transpose()?;
    let baselines = content_baselines(&downloaded.skill_root)?;
    let hash = &baselines.version_hash;
    let protection_hash = &baselines.protection.hash;

    let mut existing = store.list_skills()?;
    if let Some(source) = &source {
        reject_existing_lineage(repo, &existing, source)?;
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
        ensure_copies_unmodified(store, &existing_skill.id)?;
        let inspection = inspect_local(repo, existing_skill)?;
        if inspection.state == LocalState::Missing {
            return Err(missing_library_error(existing_skill));
        }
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
        context.check_cancelled()?;
        if inspection.state == LocalState::Clean
            && existing_skill.baseline_hash.as_deref() == Some(hash.as_str())
        {
            let copy_failures = refresh_copies(store, repo, existing_skill, context)?;
            return Ok(CommitOutcome {
                skill: existing_skill.clone(),
                reused: true,
                updated: false,
                unmanaged_copy: None,
                copy_failures,
            });
        }
        context.progress(commit_progress)?;
        replace_skill_files(repo, existing_skill, &downloaded.skill_root, || {
            store.update_skill_local_reimport(
                &existing_skill.id,
                local,
                downloaded.revision.as_deref(),
                hash,
                protection_hash,
                Utc::now().timestamp_millis(),
            )
        })?;
        context.library_changed();
        let skill = store
            .skill(&existing_skill.id)?
            .ok_or_else(|| AppError::internal("skill disappeared after reimport"))?;
        let copy_failures = refresh_copies(store, repo, &skill, context)?;
        return Ok(CommitOutcome {
            skill,
            reused: false,
            updated: true,
            unmanaged_copy: None,
            copy_failures,
        });
    }
    let (unmanaged_copy, occupied) = inspect_library_roots(repo, &existing, &skill_name)?;

    let relative_root = allocate_name(&skill_name, &occupied)?;
    context.progress(commit_progress)?;

    existing = store.list_skills()?;
    if let Some(source) = &source {
        reject_existing_lineage(repo, &existing, source)?;
    }
    let final_root_key = root_key(&relative_root);
    if existing
        .iter()
        .any(|skill| skill.root_key == final_root_key)
    {
        return Err(target_conflict(&relative_root));
    }

    let skill = new_installed_skill(downloaded, relative_root, source, hash, protection_hash);
    let verification = GitVerification::from_download(&skill, downloaded, hash);
    publish_new_skill(repo, downloaded, &skill, || {
        store.insert_verified_skill(&skill, verification.as_ref())
    })?;

    context.library_changed();
    Ok(CommitOutcome {
        skill,
        reused: false,
        updated: false,
        unmanaged_copy,
        copy_failures: Vec::new(),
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

fn reject_existing_lineage(
    repo: &CentralRepo,
    existing: &[InstalledSkill],
    source: &SkillSource,
) -> Result<()> {
    if !source.is_remote() {
        return Ok(());
    }
    if let Some(skill) = existing.iter().find(|skill| {
        skill
            .source
            .as_ref()
            .is_some_and(|installed| same_source(installed, source))
    }) {
        reject_existing_source(repo, skill)?;
    }
    Ok(())
}

fn reject_existing_source(repo: &CentralRepo, skill: &InstalledSkill) -> Result<()> {
    let path = repo.skill_path(&skill.root_relpath)?;
    match fs::symlink_metadata(path) {
        Ok(_) => Err(AppError::new(
            ErrorCode::Conflict,
            "this source is already installed; use update instead",
        )
        .with_details(serde_json::json!({ "skillId": skill.id }))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Err(missing_library_error(skill))
        }
        Err(error) => Err(error.into()),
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
    source: Option<SkillSource>,
    hash: &str,
    protection_hash: &str,
) -> InstalledSkill {
    let now = Utc::now().timestamp_millis();
    InstalledSkill {
        id: Uuid::new_v4().to_string(),
        display_name: last_component(&relative_root).to_owned(),
        root_key: root_key(&relative_root),
        root_relpath: relative_root,
        source,
        installed_revision: downloaded.revision.clone(),
        remote_revision: None,
        baseline_hash: Some(hash.to_string()),
        protection_hash: Some(protection_hash.to_string()),
        current_hash: Some(protection_hash.to_string()),
        local_state: LocalState::Clean,
        update_state: UpdateState::Unknown,
        update_checked_at: None,
        created_at: now,
        updated_at: now,
        last_error: None,
    }
}

fn publish_new_skill(
    repo: &CentralRepo,
    downloaded: &DownloadedSkill,
    skill: &InstalledSkill,
    commit: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let target = repo.skill_path(&skill.root_relpath)?;
    ensure_target_missing(&target, &skill.root_relpath)?;
    let created_parents = create_parent_directories(&target)?;
    if let Err(error) = repo
        .skill_path(&skill.root_relpath)
        .and_then(|_| ensure_target_missing(&target, &skill.root_relpath))
    {
        cleanup_parent_directories(&created_parents);
        return Err(error);
    }
    if let Err(error) = fs::rename(&downloaded.skill_root, &target) {
        cleanup_parent_directories(&created_parents);
        return Err(error.into());
    }
    if let Err(error) = commit() {
        if let Err(rollback_error) = fs::rename(&target, &downloaded.skill_root) {
            return Err(AppError::internal(format!(
                "database insert failed ({error}); skill rollback failed ({rollback_error}); new files remain at {}",
                target.display()
            )));
        }
        cleanup_parent_directories(&created_parents);
        return Err(error);
    }
    Ok(())
}

/// Takes an Agent-scanned Skill into the library and records its original
/// directory as a copy deployment in the same local commit.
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
    let existing_target = deploy_service::find_target(store, &root, DeployScope::Global)?;
    if let Some(target) = &existing_target {
        deploy_service::ensure_target_writable(store, repo, &target.id)?;
    }
    let metadata = fs::symlink_metadata(&source_root)
        .map_err(|_| takeover_source_changed(origin, "the source directory is missing"))?;
    if is_link(&metadata) || !metadata.is_dir() {
        return Err(takeover_source_changed(
            origin,
            "the source directory is not a real directory",
        ));
    }
    // Compare the raw source directory baseline captured at staging time with
    // the source directory right now, so `.git` or other skipped entries never
    // cause a false mismatch against the filtered staged tree.
    let (source_protection, source_baseline) =
        baseline::compute_both(&source_root).map_err(|error| {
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

    let baselines = content_baselines(&downloaded.skill_root)?;
    let skill_name = downloaded.metadata.name.clone();
    let existing = store.list_skills()?;
    let (unmanaged_copy, occupied) = inspect_library_roots(repo, &existing, &skill_name)?;
    let relative_root = allocate_name(&skill_name, &occupied)?;
    let skill = new_installed_skill(
        downloaded,
        relative_root,
        None,
        &baselines.version_hash,
        &baselines.protection.hash,
    );

    let dir_name = origin.source_dir_name.as_str();
    let dir_key = agent_paths::name_key(dir_name);
    let final_path = root.join(dir_name);
    if let Some(target) = &existing_target
        && let Some(other) = store
            .deployment_records_for_target(&target.id)?
            .into_iter()
            .find(|record| record.dir_key == dir_key)
    {
        return Err(deploy_service::refusal(
            "name_taken",
            Some(&final_path),
            &origin.agent_key,
            &skill.id,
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
    let target = store.ensure_target(&root, DeployScope::Global, None)?;
    let record = DeploymentRecord {
        target_id: target.id.clone(),
        target_root: target.root_path.clone(),
        skill_id: skill.id.clone(),
        dir_name: dir_name.to_owned(),
        dir_key,
        mode: DeployMode::Copy,
        deployed_hash: Some(source_protection),
        deployed_version_hash: Some(source_baseline),
    };
    publish_new_skill(repo, downloaded, &skill, || {
        store.commit_takeover(&skill, &record)
    })?;

    context.library_changed();
    context.deployment_changed();
    Ok(CommitOutcome {
        skill,
        reused: false,
        updated: false,
        unmanaged_copy,
        copy_failures: Vec::new(),
    })
}
