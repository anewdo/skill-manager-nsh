use std::fs;
use std::path::{Path, PathBuf};

use crate::core::central_repo::{CentralRepo, resolve_within};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{InstalledSkill, OperationProgress};

pub(crate) fn progress(phase: &str, cancellable: bool) -> OperationProgress {
    OperationProgress {
        phase: phase.to_string(),
        current: None,
        total: None,
        bytes: None,
        bytes_total: None,
        detail: None,
        cancellable,
    }
}

/// Deployed Skills must be retracted before renaming.
pub(super) fn deployed_error(skill_id: &str, display_name: &str) -> AppError {
    AppError::new(
        ErrorCode::Conflict,
        format!("{display_name} is deployed to an Agent; retract it first"),
    )
    .with_details(serde_json::json!({
        "reason": "deployed",
        "skill": skill_id,
    }))
}

pub(super) fn target_conflict(relative_root: &str) -> AppError {
    AppError::new(
        ErrorCode::Conflict,
        format!("skill target already exists: {relative_root}"),
    )
}

pub(super) fn ensure_target_missing(target: &Path, relative_root: &str) -> Result<()> {
    match fs::symlink_metadata(target) {
        Ok(_) => Err(target_conflict(relative_root)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn create_parent_directories(target: &Path) -> Result<Vec<PathBuf>> {
    let parent = target
        .parent()
        .ok_or_else(|| AppError::unsafe_path("skill target has no parent"))?;
    let mut missing = Vec::new();
    let mut current = Some(parent);
    while let Some(path) = current {
        match fs::symlink_metadata(path) {
            Ok(_) => break,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                missing.push(path.to_path_buf());
                current = path.parent();
            }
            Err(error) => return Err(error.into()),
        }
    }
    if let Err(error) = fs::create_dir_all(parent) {
        cleanup_parent_directories(&missing);
        return Err(error.into());
    }
    Ok(missing)
}

pub(super) fn cleanup_parent_directories(created: &[PathBuf]) {
    for path in created {
        let _ = fs::remove_dir(path);
    }
}

pub(super) fn last_component(relative: &str) -> &str {
    relative.rsplit(['/', '\\']).next().unwrap_or(relative)
}

pub(super) fn skill_not_found() -> AppError {
    AppError::new(ErrorCode::NotFound, "skill was not found")
}

pub(super) fn missing_library_error(skill: &InstalledSkill) -> AppError {
    AppError::new(
        ErrorCode::NotFound,
        "library directory is missing; delete the record in Library before reinstalling or importing",
    )
    .with_details(serde_json::json!({
        "reason": "library_missing",
        "skillId": skill.id,
    }))
}

pub(super) fn local_modified_error(skill: &InstalledSkill, message: &str) -> AppError {
    AppError::new(ErrorCode::LocalModified, message).with_details(serde_json::json!({
        "skillId": skill.id,
        "displayName": skill.display_name,
    }))
}

pub(super) fn rollback_error(backup: &Path, error: &AppError, rollback: &AppError) -> AppError {
    AppError::internal(format!(
        "library operation failed ({error}); restoring the original files failed ({rollback}); original files remain at {}",
        backup.display()
    ))
    .with_details(serde_json::json!({
        "reason": "library_rollback_failed",
        "backupPath": backup.to_string_lossy(),
    }))
}

pub(super) fn backup_original_files(
    repo: &CentralRepo,
    source: &Path,
    name: &str,
) -> Result<PathBuf> {
    let relative = format!("recovery/{name}");
    let backup = resolve_within(repo.root(), &relative)?;
    fs::create_dir_all(backup.parent().unwrap())?;
    ensure_target_missing(&backup, &relative)?;
    fs::rename(source, &backup)?;
    Ok(backup)
}

pub(super) fn restore_original_files(backup: &Path, target: &Path, error: &AppError) -> Result<()> {
    ensure_target_missing(target, &target.to_string_lossy())
        .and_then(|()| fs::rename(backup, target).map_err(AppError::from))
        .map_err(|rollback| rollback_error(backup, error, &rollback))
}
