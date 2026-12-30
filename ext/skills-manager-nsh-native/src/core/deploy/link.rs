use std::fs;
use std::path::Path;

use crate::core::agents::common::is_link;
use crate::core::agents::paths;
use crate::core::error::Result;

/// A directory link from an Agent's Skills root to a library Skill.
///
/// Windows gets a junction, which needs no elevated privilege; every other
/// platform gets a directory symlink. Both are only ever directory links.
pub fn create(target: &Path, link: &Path) -> Result<()> {
    #[cfg(test)]
    if crate::core::deploy::testing::take_link_create_failure() {
        return Err(crate::core::error::AppError::new(
            crate::core::error::ErrorCode::Io,
            "injected link creation failure",
        ));
    }
    #[cfg(windows)]
    {
        junction::create(target, link)?;
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(target, link)?;
    }
    Ok(())
}

/// Removes the link itself; the Skill it points at is untouched.
pub fn remove(link: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(link)?;
    if !is_link(&metadata) {
        return Err(crate::core::error::AppError::unsafe_path(format!(
            "not a link: {}",
            link.display()
        )));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if metadata.is_dir() || metadata.file_type().is_symlink_dir() {
            fs::remove_dir(link)?;
        } else {
            fs::remove_file(link)?;
        }
    }
    #[cfg(not(windows))]
    {
        fs::remove_file(link)?;
    }
    Ok(())
}

/// True while the link resolves to exactly the Skill root.
///
/// The recorded target is compared as a path, without walking it: a junction
/// stores where it points even when the volume mapping hides that path.
pub fn points_to(link: &Path, skill_root: &Path) -> Result<bool> {
    if let (Ok(resolved), Ok(skill)) = (fs::canonicalize(link), fs::canonicalize(skill_root)) {
        return Ok(paths::same_path(&resolved, &skill));
    }
    let resolved = target_of(link)?;
    let resolved = if resolved.is_absolute() {
        resolved
    } else {
        link.parent()
            .unwrap_or_else(|| Path::new(""))
            .join(resolved)
    };
    Ok(paths::same_path(&resolved, skill_root))
}

/// Where the link says it goes, for showing the entry's detail.
pub fn read_target(link: &Path) -> Option<String> {
    target_of(link).ok().map(|target| paths::display(&target))
}

pub(crate) fn target_of(link: &Path) -> Result<std::path::PathBuf> {
    #[cfg(windows)]
    {
        match junction::get_target(link) {
            Ok(target) => Ok(target),
            // A directory symlink is not a junction; read it as a symlink.
            Err(_) => Ok(fs::read_link(link)?),
        }
    }
    #[cfg(not(windows))]
    {
        Ok(fs::read_link(link)?)
    }
}
