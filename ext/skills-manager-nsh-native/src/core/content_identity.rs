use std::borrow::Cow;
use std::fs;
use std::path::{Component, Path, PathBuf};

use nsh_core::prelude::JsObject;
use serde::Serialize;
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use super::agents::common::is_link;
use super::error::{AppError, ErrorCode, Result};

const IGNORED_NAMES: &[&str] = &[".git", ".DS_Store", "Thumbs.db"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentEntry {
    pub relative_path: String,
    pub path: PathBuf,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsObject)]
pub struct ContentSummary {
    pub hash: String,
    pub file_count: u64,
    pub total_bytes: u64,
}

pub struct ContentBaselines {
    pub version_hash: String,
    pub protection: ContentSummary,
}

pub fn is_resource(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "svg" | "png" | "jpg" | "jpeg" | "webp" | "gif" | "wav" | "mp3" | "mp4"
            )
        })
}

pub fn content_hash(root: &Path) -> Result<String> {
    Ok(content_summary(root)?.hash)
}

pub fn content_summary(root: &Path) -> Result<ContentSummary> {
    let baselines = summarize(root, true)?;
    Ok(ContentSummary {
        hash: baselines.version_hash,
        ..baselines.protection
    })
}

pub fn protection_summary(root: &Path) -> Result<ContentSummary> {
    Ok(summarize(root, false)?.protection)
}

pub fn content_baselines(root: &Path) -> Result<ContentBaselines> {
    summarize(root, true)
}

fn summarize(root: &Path, full: bool) -> Result<ContentBaselines> {
    let entries = content_entries(root)?;
    let mut hasher = Sha256::new();
    let mut protection = Sha256::new();
    let mut total_bytes = 0_u64;
    for entry in &entries {
        if full {
            write_frame(&mut hasher, entry.relative_path.as_bytes());
        }
        write_frame(&mut protection, entry.relative_path.as_bytes());
        let resource = is_resource(&entry.path);
        // 大量小资源逐一打开成本高，库内覆盖、删除与确认只核对路径和大小。
        // 同路径、同大小的资源修改有意不识别；完整新版判定仍读取全部内容，复用本次读取。
        if resource {
            let size = entry.size;
            write_frame(&mut protection, &size.to_le_bytes());
            if !full {
                total_bytes += size;
                continue;
            }
        }
        let content = fs::read(&entry.path)?;
        total_bytes += content.len() as u64;
        let normalized = normalize_content(&content);
        if full {
            write_frame(&mut hasher, normalized.as_ref());
        }
        if !resource {
            write_frame(&mut protection, normalized.as_ref());
        }
    }
    Ok(ContentBaselines {
        version_hash: if full {
            hex::encode(hasher.finalize())
        } else {
            String::new()
        },
        protection: ContentSummary {
            hash: hex::encode(protection.finalize()),
            file_count: entries.len() as u64,
            total_bytes,
        },
    })
}

pub fn content_entries(root: &Path) -> Result<Vec<ContentEntry>> {
    let metadata = fs::symlink_metadata(root)?;
    if is_link(&metadata) || !metadata.is_dir() {
        return Err(AppError::unsafe_path(format!(
            "content root must be a real directory: {}",
            root.display()
        )));
    }

    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0
                || !IGNORED_NAMES.contains(&entry.file_name().to_string_lossy().as_ref())
        });
    let mut entries = Vec::new();
    for entry in walker {
        let entry = entry.map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        let file_type = entry.file_type();
        let metadata = entry
            .metadata()
            .map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        let linked = is_link(&metadata);
        if linked {
            return Err(AppError::unsafe_path(format!(
                "symbolic links are not allowed: {}",
                entry.path().display()
            )));
        }
        if file_type.is_dir() {
            continue;
        }
        if !file_type.is_file() {
            return Err(AppError::unsafe_path(format!(
                "special files are not allowed: {}",
                entry.path().display()
            )));
        }
        entries.push(ContentEntry {
            relative_path: relative_path(root, entry.path())?,
            size: metadata.len(),
            path: entry.into_path(),
        });
    }
    entries.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    Ok(entries)
}

fn normalize_content(content: &[u8]) -> Cow<'_, [u8]> {
    if content.contains(&0) {
        return Cow::Borrowed(content);
    }
    let Ok(text) = std::str::from_utf8(content) else {
        return Cow::Borrowed(content);
    };
    let needs_crlf_normalization = text.contains("\r\n");
    let needs_trailing_newline_normalization = text.ends_with('\n');
    if !needs_crlf_normalization && !needs_trailing_newline_normalization {
        return Cow::Borrowed(content);
    }
    let mut normalized = if needs_crlf_normalization {
        text.replace("\r\n", "\n")
    } else {
        text.to_owned()
    };
    if normalized.ends_with('\n') {
        normalized.pop();
    }
    Cow::Owned(normalized.into_bytes())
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
                    .ok_or_else(|| AppError::unsafe_path("content path is not valid UTF-8"))?,
            ),
            _ => return Err(AppError::unsafe_path("content path escapes its root")),
        }
    }
    Ok(parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::test_support::TempDir;

    fn write(root: &Path, relative: &str, content: &[u8]) {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    #[test]
    fn resource_protection_checks_paths_and_sizes_while_versions_read_content() {
        for extension in [
            "SVG", "png", "JpG", "jpeg", "webp", "gif", "wav", "mp3", "mp4",
        ] {
            assert!(is_resource(Path::new(&format!("asset.{extension}"))));
        }
        let root = TempDir::new();
        write(root.path(), "image.SVG", b"first");
        let before = content_baselines(root.path()).unwrap();
        assert_eq!(before.protection, protection_summary(root.path()).unwrap());
        write(root.path(), "image.SVG", b"other");
        assert_eq!(
            before.protection.hash,
            protection_summary(root.path()).unwrap().hash
        );
        assert_ne!(before.version_hash, content_hash(root.path()).unwrap());
        fs::rename(
            root.path().join("image.SVG"),
            root.path().join("renamed.SVG"),
        )
        .unwrap();
        assert_ne!(
            before.protection.hash,
            protection_summary(root.path()).unwrap().hash
        );
        fs::rename(
            root.path().join("renamed.SVG"),
            root.path().join("image.SVG"),
        )
        .unwrap();
        write(root.path(), "image.SVG", b"larger");
        assert_ne!(
            before.protection.hash,
            protection_summary(root.path()).unwrap().hash
        );
        write(root.path(), "image.SVG", b"first");
        for name in [
            "script.py",
            "config.json",
            "README.md",
            "unknown.bin",
            "noextension",
        ] {
            write(root.path(), name, b"first");
            let original = protection_summary(root.path()).unwrap();
            write(root.path(), name, b"other");
            assert_ne!(original.hash, protection_summary(root.path()).unwrap().hash);
        }
    }

    #[test]
    fn identical_trees_have_deterministic_hashes() {
        let left = TempDir::new();
        let right = TempDir::new();
        for root in [left.path(), right.path()] {
            write(
                root,
                "SKILL.md",
                b"---\nname: demo\ndescription: Demo\n---\n",
            );
            write(root, "assets/.hidden", b"hidden");
            write(root, "assets/empty.bin", b"");
        }

        assert_eq!(
            content_hash(left.path()).unwrap(),
            content_hash(right.path()).unwrap()
        );
    }

    #[test]
    fn text_eol_and_one_trailing_newline_do_not_change_identity() {
        let left = TempDir::new();
        let right = TempDir::new();
        write(left.path(), "SKILL.md", b"first\r\nsecond\r\n");
        write(right.path(), "SKILL.md", b"first\nsecond");

        assert_eq!(
            content_hash(left.path()).unwrap(),
            content_hash(right.path()).unwrap()
        );
    }

    #[test]
    fn extra_blank_lines_and_real_text_edits_still_change_identity() {
        let left = TempDir::new();
        let right = TempDir::new();
        write(left.path(), "SKILL.md", b"first\n\n");
        write(right.path(), "SKILL.md", b"first");
        assert_ne!(
            content_hash(left.path()).unwrap(),
            content_hash(right.path()).unwrap()
        );

        write(left.path(), "SKILL.md", b"first\nsecond");
        write(right.path(), "SKILL.md", b"first\nchanged");
        assert_ne!(
            content_hash(left.path()).unwrap(),
            content_hash(right.path()).unwrap()
        );
    }

    #[test]
    fn binary_eol_bytes_are_never_normalized() {
        let left = TempDir::new();
        let right = TempDir::new();
        write(left.path(), "blob.bin", b"\xff\r\n");
        write(right.path(), "blob.bin", b"\xff\n");

        assert_ne!(
            content_hash(left.path()).unwrap(),
            content_hash(right.path()).unwrap()
        );
    }

    #[test]
    fn additions_deletions_renames_and_empty_files_change_identity() {
        let root = TempDir::new();
        write(root.path(), "SKILL.md", b"skill");
        let baseline = content_hash(root.path()).unwrap();

        write(root.path(), "empty.txt", b"");
        let with_empty = content_hash(root.path()).unwrap();
        assert_ne!(baseline, with_empty);

        fs::rename(
            root.path().join("empty.txt"),
            root.path().join("renamed.txt"),
        )
        .unwrap();
        assert_ne!(with_empty, content_hash(root.path()).unwrap());

        fs::remove_file(root.path().join("renamed.txt")).unwrap();
        assert_eq!(baseline, content_hash(root.path()).unwrap());

        write(root.path(), "SKILL.md", b"changed");
        assert_ne!(baseline, content_hash(root.path()).unwrap());
    }

    #[test]
    fn only_explicit_system_files_are_excluded() {
        let root = TempDir::new();
        write(root.path(), "SKILL.md", b"skill");
        let baseline = content_hash(root.path()).unwrap();
        for ignored in [".git/config", ".DS_Store", "nested/Thumbs.db"] {
            write(root.path(), ignored, b"ignored");
        }
        assert_eq!(baseline, content_hash(root.path()).unwrap());

        write(root.path(), ".gitignore", b"target/");
        assert_ne!(baseline, content_hash(root.path()).unwrap());
    }

    #[test]
    fn path_and_content_fields_are_length_framed() {
        let left = TempDir::new();
        let right = TempDir::new();
        write(left.path(), "ab", b"c");
        write(right.path(), "a", b"bc");

        assert_ne!(
            content_hash(left.path()).unwrap(),
            content_hash(right.path()).unwrap()
        );
    }

    #[cfg(unix)]
    #[test]
    fn identity_rejects_symbolic_links() {
        let root = TempDir::new();
        let outside = TempDir::new();
        std::os::unix::fs::symlink(outside.path(), root.path().join("linked")).unwrap();

        assert_eq!(
            content_hash(root.path()).unwrap_err().code,
            ErrorCode::UnsafePath
        );
    }
}
