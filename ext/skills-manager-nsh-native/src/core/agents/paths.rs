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
    for segment in split_segments(text) {
        match segment {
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

/// The Skills directory an Agent uses inside a project, relative to the project root.
///
/// A configured project path wins; otherwise the portion of the global Skills
/// directory below home is used, swapping the home root for the project root.
pub fn project_skills_relative(
    global_skills_path: &Path,
    project_skills_path: Option<&str>,
    home: &Path,
) -> Result<String> {
    if let Some(relative) = project_skills_path
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        return Ok(relative.replace('\\', "/"));
    }
    relative_under_home(global_skills_path, home).ok_or_else(|| {
        AppError::invalid_path("the project skills path cannot be derived from the global path")
            .with_details(json!({ "field": "project", "reason": "not_derivable" }))
    })
}

fn relative_under_home(global: &Path, home: &Path) -> Option<String> {
    let global_display = display(global);
    let home_display = display(home);
    let global_parts = split_segments(&global_display).collect::<Vec<_>>();
    let home_parts = split_segments(&home_display).collect::<Vec<_>>();
    if home_parts.is_empty() || global_parts.len() <= home_parts.len() {
        return None;
    }
    for (global_part, home_part) in global_parts.iter().zip(home_parts.iter()) {
        if name_key(global_part) != name_key(home_part) {
            return None;
        }
    }
    Some(global_parts[home_parts.len()..].join("/"))
}

fn split_segments(text: &str) -> impl Iterator<Item = &str> {
    text.split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
}

/// Joins a project root and a relative Skills path into the project's Skills directory.
pub fn project_skills_root(root: &Path, relative: &str) -> PathBuf {
    join_segments(root, relative)
}

/// Reads a project root from user input: already absolute and normalized, without touching disk.
pub fn parse_project_root(input: &str) -> Result<PathBuf> {
    let text = trim_trailing_separators(input);
    if text.is_empty() || has_dot_segment(text) || !Path::new(text).is_absolute() {
        return Err(project_root_error(
            "format",
            "the project root is not an absolute path",
        ));
    }
    Ok(normalize(Path::new(text)))
}

/// Reads a project root from user input and requires it to exist as a directory.
pub fn require_project_root(input: &str) -> Result<PathBuf> {
    let path = parse_project_root(input)?;
    match std::fs::metadata(&path) {
        Ok(metadata) if metadata.is_dir() => Ok(path),
        Ok(_) => Err(project_root_error(
            "not_directory",
            "the project root is not a directory",
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(project_root_error(
            "missing",
            "the project root does not exist",
        )),
        Err(error) => Err(project_root_error(
            "unverifiable",
            &format!("cannot inspect the project root: {error}"),
        )),
    }
}

fn project_root_error(reason: &str, detail: &str) -> AppError {
    AppError::invalid_path(format!("invalid project root: {detail}"))
        .with_details(json!({ "field": "project_root", "reason": reason }))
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
    // A drive root keeps its separator: `C:` alone names the drive, not a directory on it.
    #[cfg(windows)]
    if end == 2
        && trimmed.len() >= 3
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
    {
        return &trimmed[..3];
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
    split_segments(relative).fold(base.to_path_buf(), |path, segment| path.join(segment))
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
