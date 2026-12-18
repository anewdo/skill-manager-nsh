use std::fs;
use std::path::Path;
use std::sync::Arc;

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::api::handles;
use crate::api::native::{app_state, js_error, run_json, run_token_blocking, run_value};
use crate::core::archive::extract_zip;
use crate::core::directory_scan::{PathInfo, inspect, scan_directory};
use crate::core::error::{AppError, ErrorCode};
use crate::core::local_import::common::{
    ArchiveDir, LocalSourceKind, MAX_ZIP_BYTES, display_path, read_limited, resolve_local_input,
};
use crate::core::local_import::discovery::scan_skill_root;
use crate::core::local_import::staging::stage_skill;
use crate::core::log;
use crate::core::metadata::SkillMetadata;
use crate::core::sources::common::SilentObserver;

/// Filesystem observations and low-level artifact primitives shared with TSX.
#[module]
pub struct FsNative;

#[derive(Serialize)]
struct ResolvedLocalPath {
    path: String,
    kind: LocalSourceKind,
}

#[derive(Serialize)]
struct ScannedCandidate {
    root: String,
    relative_root: String,
    metadata: SkillMetadata,
}

#[derive(Serialize)]
struct ScanIssue {
    relative_root: String,
    error: AppError,
}

#[derive(Serialize)]
struct CandidateScan {
    candidates: Vec<ScannedCandidate>,
    issues: Vec<ScanIssue>,
}

#[derive(Serialize)]
struct ExtractedArchive {
    changed: bool,
    id: Option<String>,
    root: Option<String>,
    digest: Option<String>,
}

#[derive(Serialize)]
struct StagedSkill {
    id: String,
    relative_root: String,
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

    /// Resolves a local import input into a canonical folder or ZIP file path.
    pub async fn resolve_local_path(input: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let (path, kind) = resolve_local_input(&input)?;
            Ok(ResolvedLocalPath {
                path: display_path(&path),
                kind,
            })
        })
        .await
    }

    /// Snapshots one directory with entry path info and SKILL.md metadata.
    pub async fn scan_skill_directory(
        path: String,
        max_entries: u64,
    ) -> std::result::Result<JsonValue, JsError> {
        run_json(move || scan_directory(Path::new(&path), max_entries)).await
    }

    /// Walks one real directory and returns every SKILL.md candidate plus issues.
    pub async fn scan_skill_candidates(root: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let scan = scan_skill_root(Path::new(&root))?;
            Ok(CandidateScan {
                candidates: scan
                    .candidates
                    .into_iter()
                    .map(|candidate| ScannedCandidate {
                        root: display_path(&candidate.root),
                        relative_root: candidate.relative_root,
                        metadata: candidate.metadata,
                    })
                    .collect(),
                issues: scan
                    .issues
                    .into_iter()
                    .map(|issue| ScanIssue {
                        relative_root: issue.relative_root,
                        error: issue.error,
                    })
                    .collect(),
            })
        })
        .await
    }

    /// Extracts a ZIP archive into a temporary handle unless its digest matches.
    pub async fn extract_zip(
        path: String,
        old_digest: Option<String>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_json(move || {
            let path = Path::new(&path);
            let bytes = read_limited(path, MAX_ZIP_BYTES)?;
            let digest = hex::encode(Sha256::digest(&bytes));
            if old_digest.as_deref() == Some(digest.as_str()) {
                return Ok(ExtractedArchive {
                    changed: false,
                    id: None,
                    root: None,
                    digest: Some(digest),
                });
            }
            let temp = tempfile::Builder::new()
                .prefix("local-zip-")
                .tempdir_in(state.repo.staging_dir())?;
            let archive = ArchiveDir::new(temp.keep());
            extract_zip(&bytes, archive.path(), &SilentObserver)?;
            let root = display_path(archive.path());
            let id = handles::new_id();
            handles::insert_archive(id.clone(), archive);
            Ok(ExtractedArchive {
                changed: true,
                id: Some(id),
                root: Some(root),
                digest: Some(digest),
            })
        })
        .await
    }

    /// Copies one candidate into a staged artifact for an atomic commit.
    pub async fn stage_skill(
        source_root: String,
        metadata: JsonValue,
        job_id: String,
    ) -> std::result::Result<JsonValue, JsError> {
        let metadata: SkillMetadata = serde_json::from_value(metadata).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid skill metadata: {error}"
            )))
        })?;
        let state = app_state().map_err(js_error)?;
        run_token_blocking(job_id, move |context| {
            let downloaded = stage_skill(
                &state.repo.staging_dir(),
                Path::new(&source_root),
                &metadata,
                &context,
            )?;
            let id = handles::new_id();
            let payload = StagedSkill {
                id: id.clone(),
                relative_root: downloaded.relative_root.clone(),
            };
            handles::insert_staged(id, Arc::new(downloaded));
            Ok(payload)
        })
        .await
    }

    /// Releases one staged skill handle and its temporary directory.
    pub async fn release_staged(id: String) -> std::result::Result<(), JsError> {
        run_value(move || {
            handles::release_staged(&id);
            Ok(())
        })
        .await
    }

    /// Releases one extracted ZIP archive handle.
    pub async fn release_archive(id: String) -> std::result::Result<(), JsError> {
        run_value(move || {
            handles::release_archive(&id);
            Ok(())
        })
        .await
    }

    /// Appends diagnostic lines to the application log.
    pub async fn write_logs(
        category: String,
        messages: Vec<String>,
    ) -> std::result::Result<(), JsError> {
        run_value(move || {
            for message in &messages {
                log::write(&category, message);
            }
            Ok(())
        })
        .await
    }
}

fn too_large(max_bytes: u64) -> AppError {
    AppError::new(ErrorCode::InvalidSkill, "file exceeds the size limit")
        .with_details(json!({ "reason": "too_large", "max_bytes": max_bytes }))
}
