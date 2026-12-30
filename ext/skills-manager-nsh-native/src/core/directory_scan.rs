use std::fs;
use std::io::{self, Read};
use std::path::Path;

use nsh_core::prelude::JsObject;
use serde::Serialize;

use crate::core::agents::common::is_link;
use crate::core::agents::paths;
use crate::core::deploy::link;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::local_import::common::{MAX_SKILL_MD_BYTES, read_metadata};
use crate::core::metadata::{SkillMetadata, parse_skill_md_content};

#[derive(Debug, Default, Serialize, JsObject)]
pub struct PathInfo {
    /// Whether `lstat` found the entry.
    pub exists: bool,
    /// True for symlinks and Windows reparse points (directory junctions).
    pub is_link: bool,
    pub is_dir: bool,
    pub is_file: bool,
    /// Size of the entry itself, from `lstat`.
    #[prop(nullable)]
    pub size: Option<u64>,
    /// The link target resolved against the entry's parent.
    #[prop(nullable)]
    pub link_target: Option<String>,
    /// `fs::canonicalize` result, when it succeeded.
    #[prop(nullable)]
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
    #[prop(nullable)]
    pub target_size: Option<u64>,
    /// `fs::metadata` (following links) failed with an error other than NotFound.
    #[prop(nullable)]
    pub target_error: Option<String>,
    #[prop(nullable)]
    pub error: Option<String>,
    #[prop(nullable)]
    pub link_error: Option<String>,
    #[prop(nullable)]
    pub canonical_error: Option<String>,
}

#[derive(Serialize, JsObject)]
pub struct ScannedDirectoryEntry {
    pub name: String,
    pub path: String,
    pub info: PathInfo,
    #[prop(nullable)]
    pub metadata: Option<SkillMetadata>,
}

#[derive(Serialize, JsObject)]
pub struct DirectoryScan {
    pub root: PathInfo,
    pub entries: Vec<ScannedDirectoryEntry>,
    pub truncated: bool,
}

/// Snapshots one directory: path info for the root and each entry, plus
/// best-effort metadata read from each entry's `SKILL.md`.
///
/// Reads at most `max_entries + 1` names; `truncated` is true when the
/// directory holds more than `max_entries` entries.
pub(crate) fn scan_directory(root: &Path, max_entries: u64) -> Result<DirectoryScan> {
    let root_info = inspect(root);
    if !root_info.target_exists || !root_info.target_is_dir {
        return Ok(DirectoryScan {
            root: root_info,
            entries: Vec::new(),
            truncated: false,
        });
    }

    let mut names = Vec::new();
    let mut truncated = false;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        names.push(entry.file_name().to_string_lossy().into_owned());
        if names.len() as u64 > max_entries {
            truncated = true;
            break;
        }
    }
    names.sort();

    let entries = names
        .into_iter()
        .map(|name| {
            let path = root.join(&name);
            let info = inspect(&path);
            let metadata = read_entry_metadata(&path, &info);
            ScannedDirectoryEntry {
                name,
                path: paths::display(&path),
                info,
                metadata,
            }
        })
        .collect();

    Ok(DirectoryScan {
        root: root_info,
        entries,
        truncated,
    })
}

fn read_entry_metadata(path: &Path, info: &PathInfo) -> Option<SkillMetadata> {
    if !info.target_is_dir {
        return None;
    }
    if info.is_link {
        read_linked_metadata(path).ok()
    } else {
        read_metadata(path).ok()
    }
}

fn read_linked_metadata(root: &Path) -> Result<SkillMetadata> {
    let manifest = root.join("SKILL.md");
    let mut bytes = Vec::new();
    fs::File::open(&manifest)?
        .take(MAX_SKILL_MD_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SKILL_MD_BYTES {
        return Err(AppError::new(
            ErrorCode::InvalidSkill,
            format!("file exceeds the {MAX_SKILL_MD_BYTES} byte limit"),
        ));
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| AppError::new(ErrorCode::InvalidSkill, "SKILL.md is not UTF-8"))?;
    parse_skill_md_content(&content, "SKILL.md")
}

pub(crate) fn inspect(path: &Path) -> PathInfo {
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

#[cfg(test)]
mod tests {
    use std::fs;

    use super::scan_directory;
    use crate::core::test_support::TempDir;

    fn write_manifest(root: &std::path::Path, file_name: &str, name: &str, description: &str) {
        fs::create_dir_all(root).unwrap();
        let manifest = format!("---\nname: {name}\ndescription: {description}\n---\n\n# {name}\n");
        fs::write(root.join(file_name), manifest).unwrap();
    }

    #[test]
    fn scans_sorted_entries_with_metadata_and_bounds() {
        let temp = TempDir::new();
        let root = temp.path().join("agent");
        write_manifest(&root.join("alpha"), "SKILL.md", "alpha", "Alpha skill");
        fs::create_dir_all(root.join("empty")).unwrap();
        fs::write(root.join("notes.txt"), b"text").unwrap();

        let scan = scan_directory(&root, 16).unwrap();
        assert!(scan.root.target_is_dir);
        assert!(!scan.truncated);
        let names: Vec<_> = scan
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, vec!["alpha", "empty", "notes.txt"]);
        let alpha = &scan.entries[0];
        assert_eq!(alpha.metadata.as_ref().unwrap().description, "Alpha skill");
        assert_eq!(
            alpha.path,
            crate::core::agents::paths::display(&root.join("alpha"))
        );
        assert!(scan.entries[1].metadata.is_none());
        assert!(scan.entries[2].metadata.is_none());

        let capped = scan_directory(&root, 1).unwrap();
        assert!(capped.truncated);
        assert_eq!(capped.entries.len(), 2);
    }

    #[test]
    fn reports_missing_and_non_directory_roots_without_entries() {
        let temp = TempDir::new();
        let missing = temp.path().join("missing");
        let scan = scan_directory(&missing, 16).unwrap();
        assert!(!scan.root.target_exists);
        assert!(scan.entries.is_empty());

        let file = temp.path().join("file.txt");
        fs::write(&file, b"text").unwrap();
        let scan = scan_directory(&file, 16).unwrap();
        assert!(scan.root.target_exists);
        assert!(!scan.root.target_is_dir);
        assert!(scan.entries.is_empty());
    }
}
