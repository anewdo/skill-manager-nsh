use std::fs;
use std::io;
use std::path::Path;

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;
use serde_json::json;

use crate::api::native::{run_json, run_value};
use crate::core::agents::common::is_link;
use crate::core::agents::paths;
use crate::core::deploy::link;
use crate::core::error::{AppError, ErrorCode};

/// Filesystem observations shared with the TSX layer.
#[module]
pub struct FsNative;

#[derive(Debug, Default, Serialize)]
pub struct PathInfo {
    /// Whether `lstat` found the entry.
    pub exists: bool,
    /// True for symlinks and Windows reparse points (directory junctions).
    pub is_link: bool,
    pub is_dir: bool,
    pub is_file: bool,
    /// Size of the entry itself, from `lstat`.
    pub size: Option<u64>,
    /// The link target resolved against the entry's parent.
    pub link_target: Option<String>,
    /// `fs::canonicalize` result, when it succeeded.
    pub canonical: Option<String>,
    /// `fs::canonicalize` failed with NotFound (a dangling link).
    pub dangling: bool,
    /// `fs::metadata` (following links) found the target.
    pub target_exists: bool,
    /// `fs::metadata` (following links) reports a directory.
    pub target_is_dir: bool,
    /// `fs::metadata` (following links) reports a regular file.
    pub target_is_file: bool,
    /// Size of the followed target, from `stat`.
    pub target_size: Option<u64>,
    /// `fs::metadata` (following links) failed with an error other than NotFound.
    pub target_error: Option<String>,
    pub error: Option<String>,
    pub link_error: Option<String>,
    pub canonical_error: Option<String>,
}

#[module]
impl FsNative {
    /// Inspects paths without following links for the entry's own type.
    pub async fn inspect_paths(paths: Vec<String>) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let infos: Vec<PathInfo> = paths.iter().map(|path| inspect(Path::new(path))).collect();
            Ok(infos)
        })
        .await
    }

    /// Lists one directory's entry names, sorted.
    pub async fn list_directory(path: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let mut names = Vec::new();
            for entry in fs::read_dir(path)? {
                let entry = entry?;
                names.push(entry.file_name().to_string_lossy().into_owned());
            }
            names.sort();
            Ok(names)
        })
        .await
    }

    /// Reads a UTF-8 text file within a byte limit.
    pub async fn read_text_file(
        path: String,
        max_bytes: u64,
    ) -> std::result::Result<String, JsError> {
        run_value(move || {
            let metadata = fs::metadata(&path)?;
            if metadata.len() > max_bytes {
                return Err(too_large(max_bytes));
            }
            let bytes = fs::read(&path)?;
            if bytes.len() as u64 > max_bytes {
                return Err(too_large(max_bytes));
            }
            String::from_utf8(bytes).map_err(|_| {
                AppError::new(ErrorCode::InvalidSkill, "file is not valid UTF-8")
                    .with_details(json!({ "reason": "not_utf8" }))
            })
        })
        .await
    }

    /// Computes a directory tree's content hash, file count and total bytes.
    pub async fn content_summary(path: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || crate::core::content_identity::content_summary(Path::new(&path))).await
    }
}

fn too_large(max_bytes: u64) -> AppError {
    AppError::new(ErrorCode::InvalidSkill, "file exceeds the size limit")
        .with_details(json!({ "reason": "too_large", "max_bytes": max_bytes }))
}

fn inspect(path: &Path) -> PathInfo {
    let mut info = PathInfo::default();
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            info.exists = true;
            info.is_link = is_link(&metadata);
            info.is_dir = metadata.is_dir();
            info.is_file = metadata.is_file();
            info.size = Some(metadata.len());
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return info,
        Err(error) => {
            info.error = Some(error.to_string());
            return info;
        }
    }

    if info.is_link {
        match link::target_of(path) {
            Ok(target) => {
                let resolved = if target.is_absolute() {
                    target
                } else {
                    path.parent()
                        .map(|parent| parent.join(&target))
                        .unwrap_or(target)
                };
                info.link_target = Some(paths::display(&resolved));
            }
            Err(error) => info.link_error = Some(error.to_string()),
        }
    }

    match fs::metadata(path) {
        Ok(metadata) => {
            info.target_exists = true;
            info.target_is_dir = metadata.is_dir();
            info.target_is_file = metadata.is_file();
            info.target_size = Some(metadata.len());
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => info.target_error = Some(error.to_string()),
    }

    match fs::canonicalize(path) {
        Ok(canonical) => info.canonical = Some(paths::display(&canonical)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => info.dangling = true,
        Err(error) => info.canonical_error = Some(error.to_string()),
    }
    info
}
