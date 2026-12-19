use std::fs;

use chrono::Utc;
use serde_json::json;
use uuid::Uuid;

use super::common::{
    cleanup_parent_directories, create_parent_directories, ensure_target_missing,
    local_modified_error, skill_not_found,
};
use super::inspect::inspect_local;
use crate::core::central_repo::CentralRepo;
use crate::core::content_identity::content_hash;
use crate::core::deploy::service::{CopySyncFailure, ensure_copies_unmodified, refresh_copies};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{
    InstalledSkill, LocalState, OperationProgress, SkillSource, UpdateConflictPolicy,
};
use crate::core::operations::OperationContext;
use crate::core::sources::common::{DownloadedSkill, canonical_source};
use crate::core::sources::github::common::GitVerification;
use crate::core::store::Store;

/// The Skill record and canonical remote source an update downloads for.
#[derive(Debug)]
pub(crate) struct UpdatePreparation {
    pub(crate) skill: InstalledSkill,
    pub(crate) source: SkillSource,
}

/// Checks the local state before an update downloads anything and returns the
/// canonical source to download.
pub(crate) fn prepare_update(
    repo: &CentralRepo,
    store: &Store,
    id: &str,
    policy: UpdateConflictPolicy,
    context: &OperationContext,
) -> Result<UpdatePreparation> {
    context.check_cancelled()?;
    let skill = store.skill(id)?.ok_or_else(skill_not_found)?;
    let source = remote_source(&skill)?;
    // A deployed copy is refreshed after the swap; one someone changed refuses
    // the update before anything is touched.
    ensure_copies_unmodified(store, id)?;
    let initial = inspect_local(repo, &skill)?;
    if initial.state == LocalState::Modified && policy == UpdateConflictPolicy::Reject {
        store.update_local_state(
            id,
            initial
                .summary
                .as_ref()
                .map(|summary| summary.hash.as_str()),
            LocalState::Modified,
            Utc::now().timestamp_millis(),
        )?;
        return Err(local_modified_error(
            &skill,
            "local changes must be confirmed before updating this skill",
        ));
    }
    Ok(UpdatePreparation { skill, source })
}

/// One staged update ready to replace a Skill on the maintenance lane.
pub(crate) struct UpdateCommit {
    pub(crate) skill_id: String,
    pub(crate) expected_root_relpath: String,
    pub(crate) policy: UpdateConflictPolicy,
    pub(crate) progress: OperationProgress,
}

/// Atomically replaces one Skill's files and record with a staged download.
pub(crate) fn apply_prepared_update(
    repo: &CentralRepo,
    store: &Store,
    downloaded: &DownloadedSkill,
    commit: UpdateCommit,
    context: &OperationContext,
) -> Result<InstalledSkill> {
    context.check_cancelled()?;
    let hash = content_hash(&downloaded.skill_root)?;
    let remote_revision = downloaded
        .revision
        .clone()
        .or_else(|| downloaded.digest.clone());
    context.progress(commit.progress)?;

    let current = store.skill(&commit.skill_id)?.ok_or_else(skill_not_found)?;
    if current.root_relpath != commit.expected_root_relpath {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "skill was renamed by another operation",
        ));
    }
    let local = inspect_local(repo, &current)?;
    if local.state == LocalState::Modified && commit.policy == UpdateConflictPolicy::Reject {
        store.update_local_state(
            &commit.skill_id,
            local.summary.as_ref().map(|summary| summary.hash.as_str()),
            LocalState::Modified,
            Utc::now().timestamp_millis(),
        )?;
        return Err(local_modified_error(
            &current,
            "local changes must be confirmed before updating this skill",
        ));
    }

    let now = Utc::now().timestamp_millis();
    let mut verification = GitVerification::from_download(&current, downloaded, &hash);
    if let Some(verification) = &mut verification {
        verification.baseline_hash = Some(hash.clone());
    }
    let unchanged =
        local.state == LocalState::Clean && current.baseline_hash.as_deref() == Some(hash.as_str());
    if unchanged {
        store.update_skill_after_update(
            &commit.skill_id,
            remote_revision.as_deref(),
            remote_revision.as_deref(),
            &hash,
            now,
            verification.as_ref(),
        )?;
        return finish_update(store, repo, &current, context);
    }

    // The copy may have been edited while the download ran.
    ensure_copies_unmodified(store, &commit.skill_id)?;

    let target = repo.skill_path(&current.root_relpath)?;
    let created_parents = if local.summary.is_some() {
        Vec::new()
    } else {
        create_parent_directories(&target)?
    };

    let backup = if local.summary.is_some() {
        let backup_relpath = format!("update-{}", Uuid::new_v4());
        let backup_path = repo.staging_path(&backup_relpath)?;
        ensure_target_missing(&backup_path, &backup_relpath)?;
        if let Err(error) = fs::rename(&target, &backup_path) {
            cleanup_parent_directories(&created_parents);
            return Err(error.into());
        }
        Some(backup_path)
    } else {
        None
    };

    if let Err(error) = fs::rename(&downloaded.skill_root, &target) {
        let restored = match &backup {
            Some(backup_path) => fs::rename(backup_path, &target).map_err(|rollback| {
                AppError::internal(format!(
                    "placing updated files failed ({error}); restoring the original directory also failed ({rollback}); original files remain at {}",
                    backup_path.display()
                ))
            }),
            None => Ok(()),
        };
        cleanup_parent_directories(&created_parents);
        restored?;
        return Err(error.into());
    }

    if let Err(error) = store.update_skill_after_update(
        &commit.skill_id,
        remote_revision.as_deref(),
        remote_revision.as_deref(),
        &hash,
        now,
        verification.as_ref(),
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
    finish_update(store, repo, &current, context)
}

fn finish_update(
    store: &Store,
    repo: &CentralRepo,
    skill: &InstalledSkill,
    context: &OperationContext,
) -> Result<InstalledSkill> {
    context.library_changed();
    let failures = refresh_copies(store, repo, skill, context)?;
    let updated = store
        .skill(&skill.id)?
        .ok_or_else(|| AppError::internal("skill disappeared after update"))?;
    if failures.is_empty() {
        Ok(updated)
    } else {
        Err(copy_sync_error(&failures))
    }
}

/// The library and its links are current; these copies are not.
pub(super) fn copy_sync_error(failures: &[CopySyncFailure]) -> AppError {
    let paths: Vec<&str> = failures
        .iter()
        .map(|failure| failure.path.as_str())
        .collect();
    let details: Vec<serde_json::Value> = failures
        .iter()
        .map(|failure| json!({ "path": &failure.path, "message": &failure.message }))
        .collect();
    AppError::internal(format!(
        "the Skill was updated, but {} deployed copies could not be refreshed; retract and add them again",
        failures.len()
    ))
    .with_details(json!({
        "reason": "copy_sync_failed",
        "paths": paths,
        "failures": details,
    }))
}

fn remote_source(skill: &InstalledSkill) -> Result<SkillSource> {
    let source = skill
        .source
        .clone()
        .ok_or_else(|| AppError::new(ErrorCode::Unsupported, "skill has no remote source"))?;
    canonical_source(source)
}
