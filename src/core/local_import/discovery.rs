use std::fs;
use std::path::{Path, PathBuf};

use walkdir::WalkDir;

use super::common::{
    MAX_CANDIDATES, MAX_ENTRIES, check_ancestors, check_file_type, include_entry, read_metadata,
};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::metadata::{SkillMetadata, relative_path};
use crate::core::skill_path::safe_relative_path;

pub(crate) struct ScannedCandidate {
    pub root: PathBuf,
    pub relative_root: String,
    pub metadata: SkillMetadata,
}

pub(crate) struct ScannedIssue {
    pub relative_root: String,
    pub error: AppError,
}

pub(crate) struct SkillScan {
    pub candidates: Vec<ScannedCandidate>,
    pub issues: Vec<ScannedIssue>,
}

/// Walks one real directory tree and reads every SKILL.md candidate, skipping
/// links and `.git`; invalid metadata is reported per candidate.
pub(crate) fn scan_skill_root(root: &Path) -> Result<SkillScan> {
    check_ancestors(root)?;
    if !fs::symlink_metadata(root)?.is_dir() {
        return Err(AppError::unsafe_path(
            "discovery root must be a real directory",
        ));
    }
    let mut candidates = Vec::new();
    let mut issues = Vec::new();
    let mut count = 0;
    let walker = WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(include_entry);
    for entry in walker {
        let entry = entry.map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        check_file_type(&fs::symlink_metadata(entry.path())?, entry.path())?;
        if entry.depth() == 0 {
            continue;
        }
        count += 1;
        if count > MAX_ENTRIES {
            return Err(AppError::invalid_input(format!(
                "source contains more than {MAX_ENTRIES} entries"
            )));
        }
        let relative = relative_path(root, entry.path())?;
        safe_relative_path(&relative)?;
        if entry.file_type().is_file() && entry.file_name() == "SKILL.md" {
            if candidates.len() + issues.len() >= MAX_CANDIDATES {
                return Err(AppError::invalid_input(
                    "source contains more than 256 SKILL.md candidates",
                ));
            }
            let skill_root = entry.path().parent().unwrap();
            let relative_root = relative_path(root, skill_root)?;
            match read_metadata(skill_root) {
                Ok(metadata) => candidates.push(ScannedCandidate {
                    root: skill_root.to_path_buf(),
                    relative_root,
                    metadata,
                }),
                Err(error) if error.code == ErrorCode::InvalidSkill => issues.push(ScannedIssue {
                    relative_root,
                    error,
                }),
                Err(error) => return Err(error),
            }
        }
    }
    Ok(SkillScan { candidates, issues })
}
