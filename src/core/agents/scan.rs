use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::Path;

use chrono::Utc;
use serde::Serialize;

use super::super::central_repo::CentralRepo;
use super::super::error::{AppError, ErrorCode, Result};
use super::super::metadata::{parse_skill_md, parse_skill_md_content};
use super::super::model::{AgentDeploymentRecord, InstalledSkill, SourceType};
use super::super::store::Store;
use super::common::{is_link, skill_manifest};
use super::paths::{self, name_key, path_key};

const MAX_ENTRIES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentEntryKind {
    Skill,
    LibraryLink,
    ExternalLink,
    DanglingLink,
    File,
    Error,
}

/// Where a managed Skill came from: the skills.sh marketplace or an import.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentManagedSource {
    SkillsSh,
    Import,
}

impl AgentManagedSource {
    fn of(skill: &InstalledSkill) -> Self {
        let source = skill.source.as_ref();
        let from_marketplace = source.is_some_and(|source| {
            source.marketplace_skill_id.is_some() || source.source_type == SourceType::WellKnown
        });
        if from_marketplace {
            Self::SkillsSh
        } else {
            Self::Import
        }
    }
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
    pub managed_source: Option<AgentManagedSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skill_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// The manifest's description, read while scanning so a card can show it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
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
    let managed_sources: HashMap<String, AgentManagedSource> = skills
        .iter()
        .map(|skill| (skill.id.clone(), AgentManagedSource::of(skill)))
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
            &managed_sources,
            &deployments,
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
/// A folder is a Skill only when its own SKILL.md passes validation; any other
/// folder is not part of the Skills root's contents and is left out.
fn classify_entry(
    name: &str,
    path: &Path,
    library_paths: &HashMap<String, (String, String)>,
    skill_names: &HashMap<String, String>,
    managed_sources: &HashMap<String, AgentManagedSource>,
    deployments: &HashMap<String, AgentDeploymentRecord>,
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
        classify_directory(name, path)
    } else if metadata.is_file() {
        let mut entry = base_entry(name, path);
        entry.kind = AgentEntryKind::File;
        vec![entry]
    } else {
        vec![error_entry(name, path, "unsupported file type")]
    };

    // Deployment records name a directory directly under the Skills root, which
    // is the only place a scanned entry can come from.
    for entry in &mut entries {
        if let Some(deployment) = deployments.get(&name_key(&entry.name)) {
            entry.managed = true;
            entry.managed_source = Some(
                managed_sources
                    .get(&deployment.skill_id)
                    .copied()
                    .unwrap_or(AgentManagedSource::Import),
            );
            entry.skill_id = Some(deployment.skill_id.clone());
            if let Some(display_name) = skill_names.get(&deployment.skill_id) {
                entry.display_name = Some(display_name.clone());
            }
        }
    }
    entries
}

fn classify_directory(name: &str, path: &Path) -> Vec<AgentDirectoryEntry> {
    let Ok(metadata) = parse_skill_md(path) else {
        return Vec::new();
    };
    let mut entry = base_entry(name, path);
    entry.kind = AgentEntryKind::Skill;
    entry.previewable = true;
    entry.description = Some(metadata.description);
    vec![entry]
}

fn base_entry(name: &str, path: &Path) -> AgentDirectoryEntry {
    AgentDirectoryEntry {
        name: name.to_owned(),
        path: paths::display(path),
        kind: AgentEntryKind::Error,
        managed: false,
        previewable: false,
        managed_source: None,
        skill_id: None,
        display_name: None,
        description: None,
        detail: None,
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
