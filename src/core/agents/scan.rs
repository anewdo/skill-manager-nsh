use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::Path;

use chrono::Utc;
use serde::Serialize;

use super::super::central_repo::CentralRepo;
use super::super::error::{AppError, ErrorCode, Result};
use super::super::metadata::parse_skill_md_content;
use super::super::model::AgentDeploymentRecord;
use super::super::store::Store;
use super::common::{is_link, skill_manifest};
use super::paths::{self, name_key, path_key};

const MAX_ENTRIES: usize = 4096;
/// Bounds the extra read when a folder without SKILL.md is inspected one level down.
const MAX_CHILDREN_PER_FOLDER: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentEntryKind {
    Skill,
    LibraryLink,
    ExternalLink,
    DanglingLink,
    Folder,
    File,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentDirectoryEntry {
    pub name: String,
    pub path: String,
    pub kind: AgentEntryKind,
    pub managed: bool,
    /// A SKILL.md can be read for this entry when the user explicitly previews it.
    pub previewable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skill_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// The manifest's description, read while scanning so a card can show it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Set for a Skill found one level below a wrapper folder: `wrapper/child`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentScanIssue {
    pub path: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AgentDirectorySnapshot {
    pub agent_key: String,
    pub root_path: String,
    pub exists: bool,
    pub entries: Vec<AgentDirectoryEntry>,
    pub issues: Vec<AgentScanIssue>,
    pub error: Option<AppError>,
    pub truncated: bool,
    pub scanned_at: i64,
}

/// Reads one Agent's main Skills directory without creating or modifying anything.
pub fn scan(
    store: &Store,
    repo: &CentralRepo,
    agent_key: &str,
    root: &Path,
) -> Result<AgentDirectorySnapshot> {
    let mut snapshot = AgentDirectorySnapshot {
        agent_key: agent_key.to_owned(),
        root_path: paths::display(root),
        exists: false,
        entries: Vec::new(),
        issues: Vec::new(),
        error: None,
        truncated: false,
        scanned_at: Utc::now().timestamp_millis(),
    };

    match fs::metadata(root) {
        Ok(metadata) if metadata.is_dir() => snapshot.exists = true,
        Ok(_) => {
            snapshot.exists = true;
            snapshot.error = Some(AppError::new(
                ErrorCode::Io,
                format!("{} is not a directory", paths::display(root)),
            ));
            return Ok(snapshot);
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(snapshot),
        Err(error) => {
            snapshot.error = Some(AppError::new(ErrorCode::Io, error.to_string()));
            return Ok(snapshot);
        }
    }

    let read_dir = match fs::read_dir(root) {
        Ok(read_dir) => read_dir,
        Err(error) => {
            snapshot.error = Some(AppError::new(ErrorCode::Io, error.to_string()));
            return Ok(snapshot);
        }
    };

    let skills = store.list_skills()?;
    let skill_names: HashMap<String, String> = skills
        .iter()
        .map(|skill| (skill.id.clone(), skill.display_name.clone()))
        .collect();
    let library_paths: HashMap<String, (String, String)> = skills
        .iter()
        .map(|skill| {
            let path = repo.skills_root().join(&skill.root_relpath);
            (
                path_key(&fs::canonicalize(&path).unwrap_or(path)),
                (skill.id.clone(), skill.display_name.clone()),
            )
        })
        .collect();
    let deployments: HashMap<String, AgentDeploymentRecord> = store
        .deployments_for_root(root)?
        .into_iter()
        .map(|deployment| (deployment.dir_key.clone(), deployment))
        .collect();

    for item in read_dir {
        if snapshot.entries.len() >= MAX_ENTRIES {
            snapshot.truncated = true;
            break;
        }
        let item = match item {
            Ok(item) => item,
            Err(error) => {
                snapshot.issues.push(AgentScanIssue {
                    path: paths::display(root),
                    message: error.to_string(),
                });
                break;
            }
        };
        let name = item.file_name().to_string_lossy().into_owned();
        if name.starts_with(crate::core::deploy::common::BACKUP_PREFIX)
            || name.starts_with(crate::core::deploy::common::STAGING_PREFIX)
        {
            continue;
        }
        let path = item.path();
        let mut found = classify_entry(
            &name,
            &path,
            &library_paths,
            &skill_names,
            &deployments,
            &mut snapshot.issues,
        );
        let remaining = MAX_ENTRIES - snapshot.entries.len();
        if found.len() > remaining {
            found.truncate(remaining);
            snapshot.truncated = true;
        }
        snapshot.entries.append(&mut found);
        if snapshot.truncated {
            break;
        }
    }

    snapshot.entries.sort_by(|left, right| {
        name_key(&left.name)
            .cmp(&name_key(&right.name))
            .then_with(|| left.name.cmp(&right.name))
            .then_with(|| left.path.cmp(&right.path))
    });
    Ok(snapshot)
}

/// A directory entry is only shown when it is a Skill, a link or a plain file.
/// Real folders that hold no SKILL.md contribute at most one level of child
/// Skills; a folder without any is dropped instead of being shown by its name.
fn classify_entry(
    name: &str,
    path: &Path,
    library_paths: &HashMap<String, (String, String)>,
    skill_names: &HashMap<String, String>,
    deployments: &HashMap<String, AgentDeploymentRecord>,
    issues: &mut Vec<AgentScanIssue>,
) -> Vec<AgentDirectoryEntry> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) => return vec![error_entry(name, path, error.to_string())],
    };

    let mut entries = if is_link(&metadata) {
        let mut entry = base_entry(name, path);
        classify_link(&mut entry, path, library_paths);
        vec![entry]
    } else if metadata.is_dir() {
        classify_directory(name, path, issues)
    } else if metadata.is_file() {
        let mut entry = base_entry(name, path);
        entry.kind = AgentEntryKind::File;
        vec![entry]
    } else {
        vec![error_entry(name, path, "unsupported file type")]
    };

    // Deployment records name a directory directly under the Skills root, so a
    // nested child Skill must not inherit a record that happens to share a name.
    for entry in &mut entries {
        if entry.relative_path.is_some() {
            continue;
        }
        if let Some(deployment) = deployments.get(&name_key(&entry.name)) {
            entry.managed = true;
            entry.skill_id = Some(deployment.skill_id.clone());
            if let Some(display_name) = skill_names.get(&deployment.skill_id) {
                entry.display_name = Some(display_name.clone());
            }
        }
    }
    entries
}

fn classify_directory(
    name: &str,
    path: &Path,
    issues: &mut Vec<AgentScanIssue>,
) -> Vec<AgentDirectoryEntry> {
    if skill_manifest(path).is_some() {
        let mut entry = base_entry(name, path);
        entry.kind = AgentEntryKind::Skill;
        entry.previewable = true;
        entry.description = manifest_description(path);
        return vec![entry];
    }

    // At most one more level: wrapper folders such as `skills/<bundle>/<skill>`.
    let children = match fs::read_dir(path) {
        Ok(children) => children,
        Err(error) => {
            issues.push(AgentScanIssue {
                path: paths::display(path),
                message: error.to_string(),
            });
            return Vec::new();
        }
    };

    let mut found = Vec::new();
    for (index, child) in children.enumerate() {
        if index >= MAX_CHILDREN_PER_FOLDER {
            issues.push(AgentScanIssue {
                path: paths::display(path),
                message: "too many child entries to inspect".to_owned(),
            });
            break;
        }
        let child = match child {
            Ok(child) => child,
            Err(error) => {
                issues.push(AgentScanIssue {
                    path: paths::display(path),
                    message: error.to_string(),
                });
                continue;
            }
        };
        let child_name = child.file_name().to_string_lossy().into_owned();
        let child_path = child.path();
        let metadata = match fs::symlink_metadata(&child_path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if is_link(&metadata) || !metadata.is_dir() || skill_manifest(&child_path).is_none() {
            continue;
        }
        let mut entry = base_entry(&child_name, &child_path);
        entry.kind = AgentEntryKind::Skill;
        entry.previewable = true;
        entry.relative_path = Some(format!("{name}/{child_name}"));
        entry.description = manifest_description(&child_path);
        found.push(entry);
    }
    found
}

fn base_entry(name: &str, path: &Path) -> AgentDirectoryEntry {
    AgentDirectoryEntry {
        name: name.to_owned(),
        path: paths::display(path),
        kind: AgentEntryKind::Error,
        managed: false,
        previewable: false,
        skill_id: None,
        display_name: None,
        description: None,
        detail: None,
        relative_path: None,
    }
}

/// The description an entry shows under its name: its manifest's frontmatter,
/// read through a link exactly like its preview would be. A manifest that fails
/// validation leaves the entry without a description instead of failing a scan.
fn manifest_description(directory: &Path) -> Option<String> {
    let manifest = skill_manifest(directory)?;
    let content = fs::read_to_string(&manifest).ok()?;
    parse_skill_md_content(&content, &paths::display(&manifest))
        .ok()
        .map(|metadata| metadata.description)
}

fn error_entry(name: &str, path: &Path, detail: impl Into<String>) -> AgentDirectoryEntry {
    let mut entry = base_entry(name, path);
    entry.detail = Some(detail.into());
    entry
}

fn classify_link(
    entry: &mut AgentDirectoryEntry,
    path: &Path,
    library_paths: &HashMap<String, (String, String)>,
) {
    match fs::read_link(path) {
        Ok(target) => {
            let resolved = if target.is_absolute() {
                target
            } else {
                path.parent()
                    .map(|parent| parent.join(&target))
                    .unwrap_or(target)
            };
            entry.detail = Some(paths::display(&resolved));
        }
        Err(error) => {
            entry.detail = Some(error.to_string());
        }
    }

    match fs::canonicalize(path) {
        Ok(canonical) => match library_paths.get(&path_key(&canonical)) {
            Some((skill_id, display_name)) => {
                entry.kind = AgentEntryKind::LibraryLink;
                entry.skill_id = Some(skill_id.clone());
                entry.display_name = Some(display_name.clone());
            }
            None => entry.kind = AgentEntryKind::ExternalLink,
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            entry.kind = AgentEntryKind::DanglingLink;
        }
        Err(error) => {
            entry.detail = Some(error.to_string());
        }
    }

    // Only a reachable link can be read; the read itself happens on an explicit
    // preview and follows the link exactly like a real directory.
    entry.previewable = matches!(
        entry.kind,
        AgentEntryKind::LibraryLink | AgentEntryKind::ExternalLink
    );
    if entry.previewable {
        entry.description = manifest_description(path);
    }
}
