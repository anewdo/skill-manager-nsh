use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use super::common::{is_link, skill_manifest};
use super::paths;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::metadata;

const MAX_SKILL_MD_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentSkillPreview {
    /// The SKILL.md that was read, for the preview subtitle.
    pub path: String,
    pub name: String,
    /// Best effort: an unreadable frontmatter must not hide the document.
    pub description: String,
    pub skill_md: String,
}

/// Reads a scanned entry's SKILL.md for an explicit user preview.
///
/// `fs::metadata` and `fs::read` follow symlinks and Windows junctions, so a
/// linked Skill directory or linked manifest reads like a real folder. Only the
/// fixed manifest name under the entry is read, with a hard byte limit.
pub fn read(root: &Path, entry_path: &str) -> Result<AgentSkillPreview> {
    let entry = validate_entry(root, entry_path)?;
    let name = entry
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let manifest = skill_manifest(&entry).ok_or_else(|| {
        AppError::new(
            ErrorCode::NotFound,
            "SKILL.md was not found in this directory entry",
        )
    })?;

    let file = fs::File::open(&manifest)?;
    if file.metadata()?.len() > MAX_SKILL_MD_BYTES {
        return Err(skill_md_too_large());
    }
    let mut bytes = Vec::new();
    file.take(MAX_SKILL_MD_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SKILL_MD_BYTES {
        return Err(skill_md_too_large());
    }
    let skill_md = String::from_utf8(bytes)
        .map_err(|_| AppError::new(ErrorCode::InvalidSkill, "SKILL.md is not UTF-8"))?;
    let description = metadata::parse_skill_md_content(&skill_md, "SKILL.md")
        .map(|value| value.description)
        .unwrap_or_default();

    Ok(AgentSkillPreview {
        path: paths::display(&manifest),
        name,
        description,
        skill_md,
    })
}

/// Only paths the read-only scan can produce are accepted: a direct child of
/// the Agent's Skills root, or one level below it. Ancestors must be real
/// directories, so a nested link cannot redirect the read outside the root.
fn validate_entry(root: &Path, raw: &str) -> Result<PathBuf> {
    let outside = || AppError::unsafe_path("entry path is outside the Agent's Skills directory");
    if raw.trim().is_empty() {
        return Err(outside());
    }
    let root = paths::normalize(root);
    let candidate = paths::normalize(Path::new(raw));
    let relative = candidate.strip_prefix(&root).map_err(|_| outside())?;
    let components: Vec<Component<'_>> = relative.components().collect();
    if components.is_empty()
        || components.len() > 2
        || components
            .iter()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(outside());
    }

    let mut ancestor = root;
    for part in &components[..components.len() - 1] {
        ancestor.push(part.as_os_str());
        let metadata = fs::symlink_metadata(&ancestor)?;
        if is_link(&metadata) || !metadata.is_dir() {
            return Err(AppError::unsafe_path(
                "entry path passes through a link or a non-directory",
            ));
        }
    }

    let metadata = fs::symlink_metadata(&candidate)?;
    if is_link(&metadata) {
        // The entry itself may be a link: an explicit preview follows it once,
        // but only to read the fixed SKILL.md name inside a directory.
        match fs::metadata(&candidate) {
            Ok(target) if target.is_dir() => {}
            _ => {
                return Err(AppError::new(
                    ErrorCode::NotFound,
                    "the linked Skill directory is unavailable",
                ));
            }
        }
    } else if !metadata.is_dir() {
        return Err(outside());
    }
    Ok(candidate)
}

fn skill_md_too_large() -> AppError {
    AppError::new(
        ErrorCode::InvalidSkill,
        "SKILL.md exceeds the 1 MiB preview limit",
    )
}
