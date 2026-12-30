use std::fs;

use chrono::Utc;
use nsh_core::prelude::JsObject;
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
#[derive(Debug, JsObject)]
pub struct ValidatedUpdate {
    pub skill: InstalledSkill,
    pub source: SkillSource,
}

/// Read-only check before an update downloads anything, returning the
/// canonical source to download. Persisting `local_state` belongs to the
/// write-locked commit phase.
pub(crate) fn validate_update(
    repo: &CentralRepo,
    store: &Store,
    id: &str,
    policy: UpdateConflictPolicy,
    context: &OperationContext,
) -> Result<ValidatedUpdate> {
    context.check_cancelled()?;
    let skill = store.skill(id)?.ok_or_else(skill_not_found)?;
    let source = remote_source(&skill)?;
    // A deployed copy is refreshed after the swap; one someone changed refuses
    // the update before anything is touched.
    ensure_copies_unmodified(store, id)?;
    let initial = inspect_local(repo, &skill)?;
    if initial.state == LocalState::Modified && policy == UpdateConflictPolicy::Reject {
        return Err(local_modified_error(
            &skill,
            "local changes must be confirmed before updating this skill",
        ));
    }
    Ok(ValidatedUpdate { skill, source })
}

/// The committed Skill and any deployed copies that could not be refreshed.
/// Once the library commit lands, copy sync issues are reported here rather
/// than failing the whole update.
#[derive(Debug, serde::Serialize, JsObject)]
pub struct UpdateOutcome {
    pub skill: InstalledSkill,
    pub copy_failures: Vec<CopySyncFailure>,
}

/// One staged update ready to replace a Skill under the write lock.
pub(crate) struct UpdateCommit {
    pub(crate) skill_id: String,
    pub(crate) expected_root_relpath: String,
    pub(crate) policy: UpdateConflictPolicy,
    pub(crate) progress: OperationProgress,
}

/// Atomically replaces one Skill's files and record with a staged download.
pub(crate) fn commit_update(
    repo: &CentralRepo,
    store: &Store,
    downloaded: &DownloadedSkill,
    commit: UpdateCommit,
    context: &OperationContext,
) -> Result<UpdateOutcome> {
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
        context.library_changed();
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
        ensure_copies_unmodified(store, &commit.skill_id)?;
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
) -> Result<UpdateOutcome> {
    context.library_changed();
    let copy_failures = refresh_copies(store, repo, skill, context)?;
    let updated = store
        .skill(&skill.id)?
        .ok_or_else(|| AppError::internal("skill disappeared after update"))?;
    Ok(UpdateOutcome {
        skill: updated,
        copy_failures,
    })
}

fn remote_source(skill: &InstalledSkill) -> Result<SkillSource> {
    let source = skill
        .source
        .clone()
        .ok_or_else(|| AppError::new(ErrorCode::Unsupported, "skill has no remote source"))?;
    canonical_source(source)
}
