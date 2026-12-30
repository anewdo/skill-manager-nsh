use std::fs;
use std::path::PathBuf;

use crate::core::central_repo::CentralRepo;
use crate::core::content_identity::{ContentSummary, protection_summary};
use crate::core::error::{AppError, Result};
use crate::core::model::{InstalledSkill, LocalState};

pub(super) struct LocalInspection {
    pub(super) path: PathBuf,
    pub(super) state: LocalState,
    pub(super) summary: Option<ContentSummary>,
}

pub(super) fn inspect_local(repo: &CentralRepo, skill: &InstalledSkill) -> Result<LocalInspection> {
    let path = repo.skill_path(&skill.root_relpath)?;
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LocalInspection {
                path,
                state: LocalState::Missing,
                summary: None,
            });
        }
        Err(error) => return Err(error.into()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(AppError::unsafe_path(format!(
            "skill root must be a real directory: {}",
            path.display()
        )));
    }

    let summary = protection_summary(&path)?;
    let state = match skill.protection_hash.as_deref() {
        Some(baseline) if baseline == summary.hash => LocalState::Clean,
        Some(_) => LocalState::Modified,
        None => LocalState::Unknown,
    };
    Ok(LocalInspection {
        path,
        state,
        summary: Some(summary),
    })
}
