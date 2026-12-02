use serde_json::json;
use std::path::{Component, Path, PathBuf};

use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::naming;

pub fn home_directory() -> Result<PathBuf> {
    dirs::home_dir()
        .ok_or_else(|| AppError::new(ErrorCode::Io, "could not determine the user home directory"))
}

/// Reads an Agent's global Skills directory input: absolute, or `~` for home.
///
/// The result is the one identity used for storage and comparison: expanded,
/// separators collapsed and, on Windows, case-folded. Links are not resolved,
/// so two spellings of the same directory stay two identities.
pub fn parse_global_path(input: &str, home: &Path) -> Result<PathBuf> {
    let text = trim_trailing_separators(input);
    if text.is_empty() {
        return Err(global_format_error("the path is empty"));
    }
    if has_dot_segment(text) {
        return Err(global_format_error("the path contains a . or .. segment"));
    }

    let expanded = if text == "~" {
        home.to_path_buf()
    } else if let Some(rest) = text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\")) {
        join_segments(home, rest)
    } else if text.starts_with('~') {
        return Err(global_format_error(
            "only ~ for the user home is expanded, not ~user",
        ));
    } else if Path::new(text).is_absolute() {
        Path::new(text).to_path_buf()
    } else {
        return Err(global_format_error("the path is not absolute"));
    };

    Ok(normalize(&expanded))
}

/// Reads an Agent's project Skills directory input, relative to a project root.
///
/// `None` means the Agent takes no part in project-level deployment.
pub fn parse_project_path(input: &str) -> Result<Option<String>> {
    let text = input.trim();
    if text.is_empty() {
        return Ok(None);
    }
    if text.starts_with('~') {
        return Err(project_format_error("~ is not a project path"));
    }
    if text.starts_with(['/', '\\']) {
        return Err(project_format_error("the path is absolute"));
    }
    if has_drive_prefix(text) {
        return Err(project_format_error("the path starts with a drive"));
    }

    let mut segments: Vec<&str> = Vec::new();
    for segment in text.split(['/', '\\']) {
        match segment {
            "" => continue,
            "." if segments.is_empty() => continue,
            "." | ".." => {
                return Err(project_format_error("the path contains a . or .. segment"));
            }
            _ => segments.push(segment),
        }
    }

    if segments.is_empty() {
        return Ok(None);
    }
    Ok(Some(segments.join("/")))
}

pub fn global_format_error(detail: &str) -> AppError {
    AppError::invalid_path(format!("invalid global skills path: {detail}"))
        .with_details(json!({ "field": "global", "reason": "format" }))
}

pub fn project_format_error(detail: &str) -> AppError {
    AppError::invalid_path(format!("invalid project skills path: {detail}"))
        .with_details(json!({ "field": "project", "reason": "format" }))
}

fn trim_trailing_separators(input: &str) -> &str {
    let trimmed = input.trim();
    let mut end = trimmed.len();
    while end > 1 {
        match trimmed.as_bytes()[end - 1] {
            b'/' | b'\\' => end -= 1,
            _ => break,
        }
    }
    &trimmed[..end]
}

fn has_dot_segment(text: &str) -> bool {
    text.split(['/', '\\'])
        .any(|segment| segment == "." || segment == "..")
}

fn has_drive_prefix(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn join_segments(base: &Path, relative: &str) -> PathBuf {
    relative
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
        .fold(base.to_path_buf(), |path, segment| path.join(segment))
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
