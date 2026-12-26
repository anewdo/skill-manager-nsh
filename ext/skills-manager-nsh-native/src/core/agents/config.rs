use std::fs;
use std::io;
use std::path::Path;

use serde::Deserialize;
use serde_json::json;

use super::{paths, registry};
use crate::core::central_repo::CentralRepo;
use crate::core::deploy;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::AgentRecord;
use crate::core::store::Store;

/// What creating a custom Agent asks for.
#[derive(Debug, Clone, Deserialize)]
pub struct AgentDraft {
    pub display_name: String,
    pub global_skills_path: String,
    #[serde(default)]
    pub project_skills_path: Option<String>,
}

/// What editing a custom Agent may change. An omitted field stays as it is; a
/// `null` project path clears it.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct AgentPatch {
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub global_skills_path: Option<String>,
    #[serde(default, deserialize_with = "present_even_when_null")]
    pub project_skills_path: Option<Option<String>>,
}

/// Creates a custom Agent after checking its directory against every other one.
pub fn create(
    store: &Store,
    repo: &CentralRepo,
    home: &Path,
    draft: AgentDraft,
) -> Result<AgentRecord> {
    let display_name = validated_name(&draft.display_name)?;
    let global = paths::parse_global_path(&draft.global_skills_path, home)?;
    let project = match draft.project_skills_path {
        Some(text) => paths::parse_project_path(&text)?,
        None => None,
    };

    let records = store.agent_records()?;
    validate_occupancy(repo, home, &global, &records, None)?;
    ensure_directory(&global)?;

    let record = AgentRecord {
        key: new_key(&records),
        display_name,
        global_skills_path: paths::display(&global),
        project_skills_path: project,
    };
    store.insert_agent(&record)?;
    Ok(record)
}

/// Applies a patch to one custom Agent.
///
/// The record moves first and the old directory is released afterwards: a
/// failed release leaves the Agent usable and reports what to tidy up.
pub fn update(
    store: &Store,
    repo: &CentralRepo,
    home: &Path,
    key: &str,
    patch: AgentPatch,
) -> Result<(AgentRecord, deploy::service::ReleaseReport)> {
    let mut record = store
        .agent_record(key)?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, format!("unknown agent: {key}")))?;
    let previous_global_path = record.global_skills_path.clone();

    if let Some(name) = patch.display_name {
        record.display_name = validated_name(&name)?;
    }
    if let Some(input) = patch.global_skills_path {
        let global = paths::parse_global_path(&input, home)?;
        let records = store.agent_records()?;
        validate_occupancy(repo, home, &global, &records, Some(key))?;
        ensure_directory(&global)?;
        record.global_skills_path = paths::display(&global);
    }
    if let Some(project) = patch.project_skills_path {
        record.project_skills_path = match project {
            Some(text) => paths::parse_project_path(&text)?,
            None => None,
        };
    }

    // The old directory stops being this Agent's Target here; what the app put
    // there is released, so nothing is left unaccounted. The new record is
    // already saved: a cleanup that fails is reported, not rolled back.
    store.update_agent(&record, &previous_global_path)?;
    let release = if paths::same_path(
        Path::new(&previous_global_path),
        Path::new(&record.global_skills_path),
    ) {
        deploy::service::ReleaseReport::default()
    } else {
        deploy::service::release_root(store, repo, Path::new(&previous_global_path), key)?
    };
    Ok((record, release))
}

/// Removes a custom Agent, giving up what it deployed in its old directory.
pub fn delete(
    store: &Store,
    repo: &CentralRepo,
    key: &str,
) -> Result<deploy::service::ReleaseReport> {
    if registry::adapter(key).is_some() {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            format!("a built-in agent cannot be removed: {key}"),
        ));
    }
    let record = store
        .agent_record(key)?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "agent was not found"))?;
    store.delete_agent(key)?;
    deploy::service::release_root(store, repo, Path::new(&record.global_skills_path), key)
}

fn validated_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::invalid_input("the agent name is empty")
            .with_details(json!({ "field": "name", "reason": "required" })));
    }
    Ok(trimmed.to_owned())
}

fn new_key(records: &[AgentRecord]) -> String {
    loop {
        let key = format!("custom_{}", uuid::Uuid::new_v4().simple());
        if registry::adapter(&key).is_none() && !records.iter().any(|record| record.key == key) {
            return key;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Relation {
    Disjoint,
    Same,
    Inside,
    Contains,
}

fn relation(left: &str, right: &str) -> Relation {
    if left == right {
        return Relation::Same;
    }
    if is_child_of(left, right) {
        return Relation::Inside;
    }
    if is_child_of(right, left) {
        return Relation::Contains;
    }
    Relation::Disjoint
}

fn is_child_of(child: &str, parent: &str) -> bool {
    child
        .strip_prefix(parent)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// Rejects a directory equal to or overlapping a built-in Agent's, another
/// custom Agent's, or the library's Skills directory.
fn validate_occupancy(
    repo: &CentralRepo,
    home: &Path,
    path: &Path,
    records: &[AgentRecord],
    exclude: Option<&str>,
) -> Result<()> {
    let key = paths::path_key(path);

    for adapter in registry::FIRST_BATCH.iter() {
        let builtin = paths::path_key(&registry::skills_path(adapter, home));
        match relation(&key, &builtin) {
            Relation::Same => {
                return Err(conflict("builtin", adapter.display_name));
            }
            Relation::Inside | Relation::Contains => {
                return Err(conflict("builtin_nested", adapter.display_name));
            }
            Relation::Disjoint => {}
        }
    }

    let library = paths::path_key(&repo.skills_root());
    match relation(&key, &library) {
        Relation::Same => return Err(conflict("central_repo", "skills")),
        Relation::Inside | Relation::Contains => {
            return Err(conflict("central_repo_nested", "skills"));
        }
        Relation::Disjoint => {}
    }

    for record in records {
        if exclude == Some(record.key.as_str()) {
            continue;
        }
        let other = paths::path_key(Path::new(&record.global_skills_path));
        match relation(&key, &other) {
            Relation::Same => return Err(conflict("custom", &record.display_name)),
            Relation::Inside | Relation::Contains => {
                return Err(conflict("custom_nested", &record.display_name));
            }
            Relation::Disjoint => {}
        }
    }

    Ok(())
}

fn conflict(reason: &str, name: &str) -> AppError {
    AppError::path_conflict(format!(
        "the Skills directory overlaps {name}'s directory ({reason})"
    ))
    .with_details(json!({ "field": "global", "reason": reason, "agent": name }))
}

/// Requires the directory, or the nearest existing ancestor of one that does
/// not exist yet, to be a directory. Creating it is a deployment's responsibility.
fn ensure_directory(path: &Path) -> Result<()> {
    let mut current = path;
    loop {
        match fs::metadata(current) {
            Ok(metadata) => {
                if metadata.is_dir() {
                    return Ok(());
                }
                return Err(AppError::invalid_path(format!(
                    "not a directory: {}",
                    current.display()
                ))
                .with_details(json!({ "field": "global", "reason": "not_directory" })));
            }
            Err(error) if is_missing(&error) => {
                current = current
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .ok_or_else(|| unverifiable(path, &error))?;
            }
            Err(error) => return Err(unverifiable(path, &error)),
        }
    }
}

fn is_missing(error: &io::Error) -> bool {
    if error.kind() == io::ErrorKind::NotFound {
        return true;
    }
    // Windows reports a file where a directory must be as ERROR_DIRECTORY.
    #[cfg(windows)]
    {
        error.raw_os_error() == Some(267)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn unverifiable(path: &Path, error: &io::Error) -> AppError {
    AppError::invalid_path(format!("cannot inspect {}: {error}", path.display()))
        .with_details(json!({ "field": "global", "reason": "unverifiable" }))
}

fn present_even_when_null<'de, D, T>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}
