use std::fs;
use std::path::Path;

use walkdir::WalkDir;

use crate::core::agents::common::is_link;
use crate::core::error::{AppError, ErrorCode, Result};

/// Copies a Skill tree into a staging directory.
///
/// Every entry comes along: hidden files, empty folders and files a skill's
/// ignore rules would skip. A link or special file stops the copy, since a
/// deployment copy is never allowed to contain one.
pub fn stage(source: &Path, staging_root: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(source)?;
    if is_link(&metadata) || !metadata.is_dir() {
        return Err(AppError::unsafe_path(format!(
            "the skill directory is not a real directory: {}",
            source.display()
        )));
    }
    fs::create_dir_all(staging_root)?;
    copy_tree(source, staging_root)
}

/// Moves a finished staging tree to its formal name on the same volume.
pub fn publish(staging_root: &Path, final_path: &Path) -> Result<()> {
    fs::rename(staging_root, final_path)?;
    Ok(())
}

fn copy_tree(source: &Path, destination: &Path) -> Result<()> {
    fs::create_dir_all(destination)?;
    for entry in WalkDir::new(source).follow_links(false) {
        let entry = entry.map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        if entry.depth() == 0 {
            continue;
        }
        let metadata = fs::symlink_metadata(entry.path())?;
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|error| AppError::unsafe_path(error.to_string()))?;
        let target = destination.join(relative);
        if is_link(&metadata) {
            return Err(AppError::unsafe_path(format!(
                "links are not allowed in a deployment copy: {}",
                entry.path().display()
            )));
        }
        if metadata.is_dir() {
            fs::create_dir_all(&target)?;
        } else if metadata.is_file() {
            fs::copy(entry.path(), &target)?;
        } else {
            return Err(AppError::unsafe_path(format!(
                "special files are not allowed in a deployment copy: {}",
                entry.path().display()
            )));
        }
    }
    Ok(())
}

/// Removes a tree the app created itself; it never follows a link.
pub fn remove_tree(path: &Path) -> Result<()> {
    #[cfg(test)]
    if crate::core::deploy::testing::take_tree_remove_failure() {
        return Err(AppError::new(
            ErrorCode::Io,
            "injected tree removal failure",
        ));
    }
    let metadata = fs::symlink_metadata(path)?;
    if is_link(&metadata) {
        return crate::core::deploy::link::remove(path);
    }
    if !metadata.is_dir() {
        return Err(AppError::unsafe_path(format!(
            "expected a directory: {}",
            path.display()
        )));
    }
    fs::remove_dir_all(path)?;
    Ok(())
}

/// Moves a copy out of the way inside its own Skills root.
pub fn move_to_backup(final_path: &Path, backup_path: &Path) -> Result<()> {
    fs::rename(final_path, backup_path)?;
    Ok(())
}

pub fn restore_backup(backup_path: &Path, final_path: &Path) -> Result<()> {
    fs::rename(backup_path, final_path)?;
    Ok(())
}
