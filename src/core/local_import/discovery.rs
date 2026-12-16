use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use super::common::{
    ArchiveDir, DiscoveryIssue, LocalCandidate, LocalOrigin, LocalSourceKind, MAX_CANDIDATES,
    MAX_ENTRIES, MAX_ZIP_BYTES, PendingCandidate, SourceSession, check_ancestors, check_file_type,
    display_path, include_entry, is_link, read_limited, read_metadata, source_id,
};
use crate::core::agents::paths as agent_paths;
use crate::core::agents::service as agent_service;
use crate::core::archive::extract_zip;
use crate::core::central_repo::CentralRepo;
use crate::core::deploy::common::{BACKUP_PREFIX, STAGING_PREFIX};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::library::install::TakeoverOrigin;
use crate::core::metadata::{SkillCandidate, relative_path};
use crate::core::model::{SkillSource, SourceType};
use crate::core::skill_path::safe_relative_path;
use crate::core::sources::common::SilentObserver;
use crate::core::store::Store;

pub(super) fn discover_source(
    repo: &CentralRepo,
    path: &Path,
    kind: LocalSourceKind,
    old_digest: Option<&str>,
) -> Option<SourceSession> {
    let mut source = SourceSession {
        id: source_id(path),
        path: path.to_path_buf(),
        kind,
        digest: None,
        candidates: Vec::new(),
        issues: Vec::new(),
        failed: false,
    };
    let result = (|| {
        check_ancestors(path)?;
        let (root, archive, digest) = if kind == LocalSourceKind::Zip {
            let bytes = read_limited(path, MAX_ZIP_BYTES)?;
            let digest = hex::encode(Sha256::digest(&bytes));
            if old_digest == Some(digest.as_str()) {
                return Ok(false);
            }
            let temp = tempfile::Builder::new()
                .prefix("local-zip-")
                .tempdir_in(repo.staging_dir())?;
            let archive = Arc::new(ArchiveDir::new(temp.keep()));
            extract_zip(&bytes, archive.path(), &SilentObserver)?;
            (archive.path().to_path_buf(), Some(archive), Some(digest))
        } else {
            (path.to_path_buf(), None, None)
        };
        let ScanResult { candidates, issues } = scan(&root)?;
        source.issues = issues
            .into_iter()
            .map(|(relative, error)| DiscoveryIssue {
                path: candidate_path(path, kind, &relative),
                error,
            })
            .collect();
        let key = source_id(path);
        let label = path
            .file_name()
            .unwrap_or(path.as_os_str())
            .to_string_lossy()
            .into_owned();
        for candidate in candidates {
            let identity = if kind == LocalSourceKind::Folder {
                source_id(&candidate.root)
            } else {
                format!(
                    "{key}:{}:{}",
                    digest.as_deref().unwrap(),
                    candidate.relative_root
                )
            };
            let id = hex::encode(Sha256::digest(
                format!(
                    "{identity}\0{}\0{}",
                    candidate.metadata.name, candidate.metadata.description
                )
                .as_bytes(),
            ));
            let origin = if kind == LocalSourceKind::Folder {
                LocalOrigin::Folder {
                    source_id: key.clone(),
                    label: label.clone(),
                }
            } else {
                LocalOrigin::Zip {
                    source_id: key.clone(),
                    label: label.clone(),
                }
            };
            let record_source = match kind {
                LocalSourceKind::Folder => Some(SkillSource {
                    source_type: SourceType::Folder,
                    source_key: format!("folder:{}", agent_paths::path_key(&candidate.root)),
                    marketplace_skill_id: None,
                    repository: None,
                    git_ref: None,
                    subpath: None,
                    url: None,
                    path: Some(agent_paths::display(&candidate.root)),
                    digest: None,
                }),
                LocalSourceKind::Zip => Some(SkillSource {
                    source_type: SourceType::Zip,
                    source_key: format!(
                        "zip:{}#{}",
                        agent_paths::path_key(path),
                        candidate.relative_root
                    ),
                    marketplace_skill_id: None,
                    repository: None,
                    git_ref: None,
                    subpath: Some(candidate.relative_root.clone()),
                    url: None,
                    path: Some(agent_paths::display(path)),
                    digest: None,
                }),
                LocalSourceKind::Agent => None,
            };
            source.candidates.push(PendingCandidate {
                view: LocalCandidate {
                    id,
                    name: candidate.metadata.name.clone(),
                    description: candidate.metadata.description.clone(),
                    path: candidate_path(path, kind, &candidate.relative_root),
                    origin,
                },
                root: candidate.root,
                metadata: candidate.metadata,
                record_source,
                takeover: None,
                _archive: archive.clone(),
            });
        }
        source.digest = digest;
        Ok(true)
    })();
    match result {
        Ok(false) => return None,
        Ok(true) => {}
        Err(error) => {
            source.failed = true;
            source.candidates.clear();
            source.issues = vec![DiscoveryIssue {
                path: display_path(path),
                error,
            }];
        }
    }
    Some(source)
}

struct ScanResult {
    candidates: Vec<SkillCandidate>,
    issues: Vec<(String, AppError)>,
}

fn scan(root: &Path) -> Result<ScanResult> {
    check_ancestors(root)?;
    if !fs::symlink_metadata(root)?.is_dir() {
        return Err(AppError::unsafe_path(
            "discovery root must be a real directory",
        ));
    }
    let mut candidates = Vec::new();
    let mut issues = Vec::new();
    let mut count = 0;
    let walker = WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(include_entry);
    for entry in walker {
        let entry = entry.map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        check_file_type(&fs::symlink_metadata(entry.path())?, entry.path())?;
        if entry.depth() == 0 {
            continue;
        }
        count += 1;
        if count > MAX_ENTRIES {
            return Err(AppError::invalid_input(format!(
                "source contains more than {MAX_ENTRIES} entries"
            )));
        }
        let relative = relative_path(root, entry.path())?;
        safe_relative_path(&relative)?;
        if entry.file_type().is_file() && entry.file_name() == "SKILL.md" {
            if candidates.len() + issues.len() >= MAX_CANDIDATES {
                return Err(AppError::invalid_input(
                    "source contains more than 256 SKILL.md candidates",
                ));
            }
            let skill_root = entry.path().parent().unwrap();
            let relative_root = relative_path(root, skill_root)?;
            match read_metadata(skill_root) {
                Ok(metadata) => candidates.push(SkillCandidate {
                    root: skill_root.to_path_buf(),
                    relative_root,
                    metadata,
                }),
                Err(error) if error.code == ErrorCode::InvalidSkill => {
                    issues.push((relative_root, error))
                }
                Err(error) => return Err(error),
            }
        }
    }
    Ok(ScanResult { candidates, issues })
}

fn candidate_path(source: &Path, kind: LocalSourceKind, relative: &str) -> String {
    if kind == LocalSourceKind::Folder {
        display_path(&source.join(if relative == "." { "" } else { relative }))
    } else {
        format!("{}!/{relative}", display_path(source))
    }
}

fn agent_source_id(agent_key: &str, root: &Path) -> String {
    hex::encode(Sha256::digest(
        format!("agent\0{agent_key}\0{}", agent_paths::path_key(root)).as_bytes(),
    ))
}

fn failed_agent_source(mut source: SourceSession, error: AppError) -> SourceSession {
    source.failed = true;
    source.candidates.clear();
    source.issues = vec![DiscoveryIssue {
        path: agent_paths::display(&source.path),
        error,
    }];
    source
}

/// Read-only scan of all Agent Skills directories for takeover candidates. Only
/// real physical directories with a valid SKILL.md are accepted; links, files
/// and already managed entries are ignored.
pub(super) fn discover_all_agent_sources(store: &Store, home: &Path) -> Result<Vec<SourceSession>> {
    let agents = agent_service::resolved_all(store, home)?;
    let deployments = store.deployment_dir_keys_by_root()?;
    let mut sources = Vec::new();
    for agent in agents {
        let root = agent_paths::normalize(&agent.skills_path);
        let empty = HashSet::new();
        let dir_keys = deployments
            .get(&agent_paths::path_key(&root))
            .unwrap_or(&empty);
        let source = discover_resolved_agent_source(&agent, home, dir_keys)?;
        if !source.candidates.is_empty() || source.failed || !source.issues.is_empty() {
            sources.push(source);
        }
    }
    Ok(sources)
}

fn discover_resolved_agent_source(
    agent: &crate::core::agents::common::ResolvedAgent,
    home: &Path,
    deployments: &HashSet<String>,
) -> Result<SourceSession> {
    let root = agent_paths::normalize(&agent.skills_path);
    let key = agent_source_id(&agent.key, &root);
    let source = SourceSession {
        id: key.clone(),
        path: root.clone(),
        kind: LocalSourceKind::Agent,
        digest: None,
        candidates: Vec::new(),
        issues: Vec::new(),
        failed: false,
    };

    match fs::metadata(&root) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => {
            return Ok(failed_agent_source(
                source,
                AppError::invalid_input("agent skills directory is not a directory"),
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(source),
        Err(error) => return Ok(failed_agent_source(source, error.into())),
    }
    let read_dir = match fs::read_dir(&root) {
        Ok(read_dir) => read_dir,
        Err(error) => return Ok(failed_agent_source(source, error.into())),
    };
    let mut source = source;
    let mut count = 0usize;
    for item in read_dir {
        count += 1;
        if count > MAX_ENTRIES {
            return Ok(failed_agent_source(
                source,
                AppError::invalid_input(format!("source contains more than {MAX_ENTRIES} entries")),
            ));
        }
        let Ok(item) = item else {
            continue;
        };
        let name = item.file_name().to_string_lossy().into_owned();
        if name.starts_with(BACKUP_PREFIX) || name.starts_with(STAGING_PREFIX) {
            continue;
        }
        let path = item.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_link(&metadata) || !metadata.is_dir() {
            continue;
        }
        if deployments.contains(&agent_paths::name_key(&name)) {
            continue;
        }
        let Ok(metadata) = read_metadata(&path) else {
            continue;
        };
        if source.candidates.len() >= MAX_CANDIDATES {
            return Ok(failed_agent_source(
                source,
                AppError::invalid_input("source contains more than 256 SKILL.md candidates"),
            ));
        }
        let identity = format!("agent\0{}\0{}", agent.key, agent_paths::path_key(&path));
        let id = hex::encode(Sha256::digest(
            format!("{identity}\0{}\0{}", metadata.name, metadata.description).as_bytes(),
        ));
        let display_name = agent.display_name.clone();
        source.candidates.push(PendingCandidate {
            view: LocalCandidate {
                id,
                name: metadata.name.clone(),
                description: metadata.description.clone(),
                path: agent_paths::display(&path),
                origin: LocalOrigin::Agent {
                    source_id: key.clone(),
                    label: display_name,
                },
            },
            root: path.clone(),
            metadata,
            record_source: None,
            takeover: Some(TakeoverOrigin {
                agent_key: agent.key.clone(),
                home: home.to_path_buf(),
                agent_root: root.clone(),
                source_root: path,
                source_dir_name: name,
            }),
            _archive: None,
        });
    }
    Ok(source)
}
