use std::fs;
use std::path::{Component, Path};

use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::core::agents::common::is_link;
use crate::core::error::{AppError, ErrorCode, Result};

/// The digest a deployed copy is allowed to be removed or replaced against.
///
/// Every entry of the directory counts, whatever its name: empty folders,
/// hidden files and files a skill's ignore rules would skip. A newline change
/// is a change too; the library's text identity does not apply here. Links and
/// special files cannot be baseline content, so meeting one refuses the tree.
pub fn compute(root: &Path) -> Result<String> {
    let metadata = fs::symlink_metadata(root)?;
    if is_link(&metadata) || !metadata.is_dir() {
        return Err(AppError::unsafe_path(format!(
            "a deployment copy must be a real directory: {}",
            root.display()
        )));
    }

    let mut entries = Vec::new();
    for entry in WalkDir::new(root).follow_links(false) {
        let entry = entry.map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        if entry.depth() == 0 {
            continue;
        }
        let metadata = fs::symlink_metadata(entry.path())?;
        let type_tag = if is_link(&metadata) {
            return Err(AppError::unsafe_path(format!(
                "links are not allowed in a deployment copy: {}",
                entry.path().display()
            )));
        } else if metadata.is_dir() {
            b'd'
        } else if metadata.is_file() {
            b'f'
        } else {
            return Err(AppError::unsafe_path(format!(
                "special files are not allowed in a deployment copy: {}",
                entry.path().display()
            )));
        };
        entries.push((
            relative_path(root, entry.path())?,
            type_tag,
            entry.path().to_path_buf(),
        ));
    }
    entries.sort_by(|left, right| left.0.cmp(&right.0));

    let mut hasher = Sha256::new();
    for (relative, type_tag, path) in entries {
        hasher.update([type_tag]);
        write_frame(&mut hasher, relative.as_bytes());
        if type_tag == b'f' {
            let content = fs::read(&path)?;
            hasher.update((content.len() as u64).to_le_bytes());
            hasher.update(&content);
        }
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn matches(root: &Path, expected: &str) -> Result<bool> {
    Ok(compute(root)? == expected)
}

fn write_frame(hasher: &mut Sha256, value: &[u8]) {
    hasher.update((value.len() as u64).to_le_bytes());
    hasher.update(value);
}

fn relative_path(root: &Path, path: &Path) -> Result<String> {
    let relative = path
        .strip_prefix(root)
        .map_err(|error| AppError::unsafe_path(error.to_string()))?;
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => parts.push(
                part.to_str()
                    .ok_or_else(|| AppError::unsafe_path("deployment path is not valid UTF-8"))?,
            ),
            _ => return Err(AppError::unsafe_path("deployment path escapes its root")),
        }
    }
    Ok(parts.join("/"))
}
