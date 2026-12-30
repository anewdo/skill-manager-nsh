use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};

use nsh_core::prelude::PropEnum;
use serde::{Deserialize, Serialize};

use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::metadata::{SkillMetadata, parse_skill_md_content};

pub(crate) const MAX_ENTRIES: usize = 32768;
pub(crate) const MAX_CANDIDATES: usize = 256;
pub(crate) const MAX_SKILL_MD_BYTES: u64 = 1024 * 1024;
pub(crate) const MAX_ZIP_BYTES: u64 = 50 * 1024 * 1024;
pub(crate) const MAX_SKILL_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum LocalSourceKind {
    #[prop(rename = "folder")]
    Folder,
    #[prop(rename = "zip")]
    Zip,
}

pub(crate) struct ArchiveDir {
    temp: Option<tempfile::TempDir>,
}

impl ArchiveDir {
    pub(crate) fn new(temp: tempfile::TempDir) -> Self {
        Self { temp: Some(temp) }
    }
}

impl Drop for ArchiveDir {
    fn drop(&mut self) {
        let Some(temp) = self.temp.take() else {
            return;
        };
        if fs::remove_dir_all(temp.path()).is_ok() || !temp.path().exists() {
            drop(temp);
            return;
        }
        let path = temp.path().to_path_buf();
        log::warn!(
            "failed to remove extracted ZIP directory immediately; retrying in background: {}",
            path.display()
        );
        if let Err(error) = std::thread::Builder::new()
            .name("local-import-cleanup".to_owned())
            .spawn(move || {
                for _ in 0..20 {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    if fs::remove_dir_all(&path).is_ok() || !path.exists() {
                        drop(temp);
                        return;
                    }
                }
                log::warn!(
                    "extracted ZIP cleanup retries exhausted; startup staging sweep will retry: {}",
                    path.display()
                );
                drop(temp);
            })
        {
            log::warn!(
                "failed to spawn ZIP cleanup retry thread ({error}); TempDir drop and startup sweep remain as backstops"
            );
        }
    }
}

pub(crate) fn resolve_local_input(input: &str) -> Result<(PathBuf, LocalSourceKind)> {
    let path = input_path(input)?;
    check_ancestors(&path)?;
    let path = path.canonicalize()?;
    let metadata = fs::symlink_metadata(&path)?;
    let kind = if metadata.is_dir() {
        LocalSourceKind::Folder
    } else if metadata.is_file()
        && path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
    {
        LocalSourceKind::Zip
    } else {
        return Err(AppError::invalid_input("choose a folder or a ZIP archive"));
    };
    Ok((path, kind))
}

fn input_path(input: &str) -> Result<PathBuf> {
    let path = if input.starts_with("file:") {
        reqwest::Url::parse(input)
            .ok()
            .and_then(|url| url.to_file_path().ok())
            .ok_or_else(|| AppError::invalid_input("invalid local file URL"))?
    } else {
        PathBuf::from(input)
    };
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err(AppError::unsafe_path(
            "local source must be an absolute path without traversal",
        ));
    }
    Ok(path)
}

pub(crate) fn read_metadata(root: &Path) -> Result<SkillMetadata> {
    let bytes = read_limited(
        &root.join("SKILL.md"),
        MAX_SKILL_MD_BYTES,
        "skill_md_too_large",
    )?;
    let content = String::from_utf8(bytes).map_err(|_| {
        AppError::new(ErrorCode::InvalidSkill, "SKILL.md is not UTF-8")
            .with_details(serde_json::json!({ "reason": "not_utf8" }))
    })?;
    parse_skill_md_content(&content, "SKILL.md")
}

/// Filters out `.git` subtrees only; links are never silently dropped here so
/// discovery can report them as issues and staging can reject them.
pub(crate) fn include_entry(entry: &walkdir::DirEntry) -> bool {
    entry.depth() == 0 || entry.file_name() != ".git"
}

pub(crate) fn read_limited(path: &Path, limit: u64, too_large_reason: &str) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    open_regular(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(AppError::new(
            ErrorCode::InvalidSkill,
            format!("file exceeds the {limit} byte limit"),
        )
        .with_details(serde_json::json!({ "reason": too_large_reason, "limit": limit })));
    }
    Ok(bytes)
}

pub(crate) fn open_regular(path: &Path) -> Result<File> {
    check_ancestors(path)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    check_file_type(&metadata, path)?;
    if !metadata.is_file() {
        return Err(AppError::unsafe_path("expected a regular file"));
    }
    Ok(file)
}

pub(crate) fn check_ancestors(path: &Path) -> Result<()> {
    for ancestor in path.ancestors() {
        check_file_type(&fs::symlink_metadata(ancestor)?, ancestor)?;
    }
    Ok(())
}

pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    let reparse = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let reparse = false;
    reparse || metadata.file_type().is_symlink()
}

pub(crate) fn check_file_type(metadata: &fs::Metadata, path: &Path) -> Result<()> {
    if is_link(metadata) || (!metadata.is_dir() && !metadata.is_file()) {
        return Err(AppError::unsafe_path(format!(
            "links and special files are not allowed: {}",
            display_path(path)
        )));
    }
    Ok(())
}

pub(crate) fn display_path(path: &Path) -> String {
    let value = path.to_string_lossy();
    if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        value.strip_prefix(r"\\?\").unwrap_or(&value).to_string()
    }
}
