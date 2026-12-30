use std::fs;
use std::path::Path;

use uuid::Uuid;

use super::common::{ensure_target_missing, missing_library_error};
use crate::core::agents::common::is_link;
use crate::core::central_repo::{CentralRepo, resolve_within};
use crate::core::error::{AppError, Result};
use crate::core::model::InstalledSkill;

pub(super) fn replace_skill_files(
    repo: &CentralRepo,
    skill: &InstalledSkill,
    staged: &Path,
    commit: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let target = repo.skill_path(&skill.root_relpath)?;
    match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => {}
        Ok(_) => {
            return Err(AppError::unsafe_path(
                "library skill path is not a real directory",
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(missing_library_error(skill));
        }
        Err(error) => return Err(error.into()),
    }
    let metadata = fs::symlink_metadata(staged)?;
    if !metadata.is_dir() || is_link(&metadata) {
        return Err(AppError::unsafe_path(
            "staged skill path is not a real directory",
        ));
    }

    // 原文件备份独立于 staging，回滚失败后仍能跨启动保留。
    let relative = format!("recovery/replace-{}", Uuid::new_v4());
    let backup = resolve_within(repo.root(), &relative)?;
    fs::create_dir_all(backup.parent().unwrap())?;
    ensure_target_missing(&backup, &relative)?;
    fs::rename(&target, &backup)?;

    let restore = |error: AppError| {
        ensure_target_missing(&target, &skill.root_relpath)
            .and_then(|()| fs::rename(&backup, &target).map_err(AppError::from))
            .map_err(|rollback| rollback_error(&backup, &error, &rollback))?;
        Err(error)
    };
    if let Err(error) = ensure_target_missing(&target, &skill.root_relpath)
        .and_then(|()| fs::rename(staged, &target).map_err(AppError::from))
    {
        return restore(error);
    }
    if let Err(error) = commit() {
        // 新文件移回暂存失败时，保持原文件备份完整。
        ensure_target_missing(staged, &staged.to_string_lossy())
            .and_then(|()| fs::rename(&target, staged).map_err(AppError::from))
            .map_err(|rollback| rollback_error(&backup, &error, &rollback))?;
        return restore(error);
    }
    let _ = fs::remove_dir_all(&backup);
    Ok(())
}

fn rollback_error(backup: &Path, error: &AppError, rollback: &AppError) -> AppError {
    AppError::internal(format!(
        "skill replacement failed ({error}); restoring the original files failed ({rollback}); original files remain at {}",
        backup.display()
    ))
    .with_details(serde_json::json!({
        "reason": "library_rollback_failed",
        "backupPath": backup.to_string_lossy(),
    }))
}
