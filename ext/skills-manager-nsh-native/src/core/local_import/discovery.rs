use std::fs;
use std::path::{Path, PathBuf};

use walkdir::WalkDir;

use super::common::{
    MAX_CANDIDATES, check_ancestors, check_file_type, display_path, include_entry, is_link,
    read_metadata,
};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::metadata::{SkillMetadata, relative_path};
use crate::core::skill_path::safe_relative_path;

const MAX_SCAN_ENTRIES: usize = 262_144;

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

/// 发现候选时跳过点号开头的子目录。暂存时仍保留 Skill 内的隐藏资源。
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
    let mut walker = WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    while let Some(entry) = walker.next() {
        let entry = entry.map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        let is_dir = entry.file_type().is_dir();
        if entry.depth() > 0 && is_dir && entry.file_name().to_string_lossy().starts_with('.') {
            walker.skip_current_dir();
            continue;
        }
        if !include_entry(&entry) {
            continue;
        }
        count += usize::from(entry.depth() > 0);
        if count > MAX_SCAN_ENTRIES {
            return Err(AppError::invalid_input(format!(
                "source contains more than {MAX_SCAN_ENTRIES} entries"
            ))
            .with_details(serde_json::json!({
                "reason": "too_many_source_entries",
                "limit": MAX_SCAN_ENTRIES,
            })));
        }
        let relative = relative_path(root, entry.path())?;
        if entry.depth() > 0 {
            safe_relative_path(&relative)?;
        }
        let metadata = entry
            .metadata()
            .map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        if is_link(&metadata) {
            let error = AppError::unsafe_path(format!(
                "links and special files are not allowed: {}",
                display_path(entry.path())
            ));
            if is_dir {
                walker.skip_current_dir();
            }
            issues.push(ScannedIssue {
                relative_root: relative,
                error,
            });
            continue;
        }
        check_file_type(&metadata, entry.path())?;
        if metadata.is_dir() {
            let manifest = entry.path().join("SKILL.md");
            let manifest_metadata = match fs::symlink_metadata(&manifest) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            #[cfg(windows)]
            {
                let mut exact_name = false;
                for child in fs::read_dir(entry.path())? {
                    if child?.file_name() == "SKILL.md" {
                        exact_name = true;
                        break;
                    }
                }
                if !exact_name {
                    continue;
                }
            }
            walker.skip_current_dir();
            if candidates.len() + issues.len() >= MAX_CANDIDATES {
                return Err(AppError::invalid_input(
                    "source contains more than 256 SKILL.md candidates",
                ));
            }
            let skill_root = entry.path();
            let relative_root = relative;
            let metadata = check_file_type(&manifest_metadata, &manifest).and_then(|()| {
                if !manifest_metadata.is_file() {
                    return Err(AppError::unsafe_path("SKILL.md must be a regular file"));
                }
                read_metadata(skill_root)
            });
            match metadata {
                Ok(metadata) => candidates.push(ScannedCandidate {
                    root: skill_root.to_path_buf(),
                    relative_root,
                    metadata,
                }),
                Err(error)
                    if matches!(error.code, ErrorCode::InvalidSkill | ErrorCode::UnsafePath) =>
                {
                    issues.push(ScannedIssue {
                        relative_root,
                        error,
                    })
                }
                Err(error) => return Err(error),
            }
        }
    }
    Ok(SkillScan { candidates, issues })
}
