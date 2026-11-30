use std::path::{Component, Path, PathBuf};

use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::naming;

pub fn home_directory() -> Result<PathBuf> {
    dirs::home_dir()
        .ok_or_else(|| AppError::new(ErrorCode::Io, "could not determine the user home directory"))
}

/// Lexically normalizes separators, verbatim prefixes and `.`/`..` components.
pub fn normalize(path: &Path) -> PathBuf {
    let text = strip_verbatim(&path.to_string_lossy());
    let mut normalized = PathBuf::new();
    for component in Path::new(&text).components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(segment) => normalized.push(segment),
        }
    }
    normalized
}

pub fn path_key(path: &Path) -> String {
    naming::root_key(&normalize(path).to_string_lossy())
}

pub fn same_path(left: &Path, right: &Path) -> bool {
    path_key(left) == path_key(right)
}

pub fn name_key(name: &str) -> String {
    naming::root_key(name)
}

pub fn display(path: &Path) -> String {
    normalize(path).to_string_lossy().into_owned()
}

fn strip_verbatim(value: &str) -> String {
    if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = value
        .strip_prefix(r"\\?\")
        .or_else(|| value.strip_prefix(r"\??\"))
    {
        return rest.to_owned();
    }
    value.to_owned()
}
