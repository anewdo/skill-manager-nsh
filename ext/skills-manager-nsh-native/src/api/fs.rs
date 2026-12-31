use std::path::Path;

use nsh_core::element::Instance;
use nsh_core::prelude::*;
use sha2::{Digest, Sha256};

use crate::api::artifacts::{ExtractedArchive, StagedSkill};
use crate::api::native::{app_state, js_error, run_short_blocking, run_task};
use crate::core::archive::extract_zip;
use crate::core::content_identity::ContentSummary;
use crate::core::directory_scan::{DirectoryScan, PathInfo, inspect, scan_directory};
use crate::core::error::{AppError, Result};
use crate::core::local_import::common::{
    ArchiveDir, LocalSourceKind, MAX_ZIP_BYTES, display_path, read_limited, resolve_local_input,
};
use crate::core::local_import::discovery::scan_skill_root;
use crate::core::local_import::staging::stage_skill;
use crate::core::metadata::{SkillMetadata, read_limited_text_file};
use crate::core::operations::{OperationContext, OperationEvent};

/// Filesystem observations and low-level artifact primitives shared with TSX.
#[module]
pub struct FsNative;

#[derive(Debug, JsObject)]
pub struct ResolvedLocalPath {
    pub path: String,
    pub kind: LocalSourceKind,
}

#[derive(Debug, JsObject)]
pub struct ScannedCandidate {
    pub root: String,
    pub relative_root: String,
    pub metadata: SkillMetadata,
}

#[derive(Debug, JsObject)]
pub struct SkillScanIssue {
    pub relative_root: String,
    pub error: AppError,
}

#[derive(Debug, JsObject)]
pub struct SkillScanResult {
    pub candidates: Vec<ScannedCandidate>,
    pub issues: Vec<SkillScanIssue>,
}

#[module]
impl FsNative {
    /// Inspects paths without following links for the entry's own type.
    pub async fn inspect_paths(paths: Vec<String>) -> std::result::Result<Vec<PathInfo>, JsError> {
        run_short_blocking(move || Ok(paths.iter().map(|path| inspect(Path::new(path))).collect()))
            .await
    }

    /// Reads a UTF-8 file with one bounded read for paths outside dataDir grants.
    pub async fn read_limited_text_file(
        path: String,
        max_bytes: u64,
    ) -> std::result::Result<Option<String>, JsError> {
        run_short_blocking(move || read_limited_text_file(Path::new(&path), max_bytes)).await
    }

    /// Computes a directory tree's content hash, file count and total bytes.
    pub async fn content_summary(
        path: String,
        purpose: String,
    ) -> std::result::Result<ContentSummary, JsError> {
        run_short_blocking(move || match purpose.as_str() {
            "version" => crate::core::content_identity::content_summary(Path::new(&path)),
            "protection" => crate::core::content_identity::protection_summary(Path::new(&path)),
            _ => Err(crate::core::error::AppError::invalid_input(
                "unsupported content summary purpose",
            )),
        })
        .await
    }

    /// Resolves a local import input into a canonical folder or ZIP file path.
    pub async fn resolve_local_path(
        input: String,
    ) -> std::result::Result<ResolvedLocalPath, JsError> {
        run_short_blocking(move || {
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
    ) -> std::result::Result<DirectoryScan, JsError> {
        run_short_blocking(move || scan_directory(Path::new(&path), max_entries)).await
    }

    /// Walks one real directory and returns every SKILL.md candidate plus issues.
    pub async fn scan_skill_candidates(
        root: String,
    ) -> std::result::Result<SkillScanResult, JsError> {
        run_short_blocking(move || {
            let scan = scan_skill_root(Path::new(&root))?;
            Ok(SkillScanResult {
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
                    .map(|issue| SkillScanIssue {
                        relative_root: issue.relative_root,
                        error: issue.error,
                    })
                    .collect(),
            })
        })
        .await
    }

    /// Extracts a ZIP archive on the blocking pool, or returns null when its digest is unchanged.
    /// The temporary directory is owned by the returned instance (or removed on error/cancel).
    pub async fn extract_zip(
        path: String,
        old_digest: Option<String>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<Option<Instance<ExtractedArchive>>, JsError> {
        let state = app_state().map_err(js_error)?;
        let staging_dir = state.repo.staging_dir();
        let extracted = run_task(task_id, on_event, move |context| {
            extract_zip_artifact(
                Path::new(&path),
                &staging_dir,
                old_digest.as_deref(),
                &context,
            )
        })
        .await?;
        Ok(extracted.map(Instance::new))
    }

    /// Copies one candidate into a staged artifact with staging progress events.
    pub async fn stage_skill(
        source_root: String,
        metadata: SkillMetadata,
        source: Option<crate::core::model::SkillSource>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<StagedSkill, JsError> {
        let state = app_state().map_err(js_error)?;
        run_task(task_id, on_event, move |context| {
            if source.as_ref().is_some_and(|source| source.is_remote()) {
                return Err(AppError::invalid_input(
                    "local staging requires a folder or ZIP source",
                ));
            }
            let downloaded = stage_skill(
                &state.repo.staging_dir(),
                Path::new(&source_root),
                &metadata,
                source.as_ref(),
                &context,
            )?;
            Ok(StagedSkill::from_downloaded(downloaded, source))
        })
        .await
    }
}

fn extract_zip_artifact(
    path: &Path,
    staging_dir: &Path,
    old_digest: Option<&str>,
    context: &OperationContext,
) -> Result<Option<ExtractedArchive>> {
    context.check_cancelled()?;
    let bytes = read_limited(path, MAX_ZIP_BYTES, "file_too_large")?;
    context.check_cancelled()?;
    let digest = hex::encode(Sha256::digest(&bytes));
    if old_digest == Some(digest.as_str()) {
        return Ok(None);
    }
    let temp = tempfile::Builder::new()
        .prefix("local-zip-")
        .tempdir_in(staging_dir)?;
    extract_zip(&bytes, temp.path(), context)?;
    context.check_cancelled()?;
    let root = display_path(temp.path());
    Ok(Some(ExtractedArchive::new(
        ArchiveDir::new(temp),
        root,
        digest,
    )))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{Cursor, Write};
    use std::sync::Arc;
    use std::time::Duration;

    use zip::write::SimpleFileOptions;

    use super::*;
    use crate::api::artifacts::{cleanup_in_background, wait_for_cleanup};
    use crate::core::error::ErrorCode;
    use crate::core::operations::test_context;
    use crate::core::tasks::CancellationToken;

    fn write_zip(path: &Path, entries: usize, entry_bytes: usize) {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let chunk = vec![b'x'; 65536];
        for index in 0..entries {
            writer
                .start_file(
                    format!("skill-{index}/SKILL.md"),
                    SimpleFileOptions::default()
                        .compression_method(zip::CompressionMethod::Deflated),
                )
                .unwrap();
            writer
                .write_all(
                    format!("---\nname: skill-{index}\ndescription: Test skill\n---\n").as_bytes(),
                )
                .unwrap();
            for _ in 0..entry_bytes / chunk.len() {
                writer.write_all(&chunk).unwrap();
            }
        }
        let bytes = writer.finish().unwrap().into_inner();
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn extract_zip_instance_owns_temp_dir_until_dispose_and_digest_match_skips() {
        let outer = tempfile::tempdir().unwrap();
        let zip_path = outer.path().join("pack.zip");
        let staging = outer.path().join("staging");
        fs::create_dir(&staging).unwrap();
        write_zip(&zip_path, 3, 65536);

        let extracted = extract_zip_artifact(&zip_path, &staging, None, &test_context(false))
            .unwrap()
            .expect("digest changed");
        let instance = Instance::new(extracted);
        let root = instance.with(ExtractedArchive::root);
        assert!(Path::new(&root).join("skill-0/SKILL.md").is_file());

        let digest = instance.with(|archive| archive.digest());
        let unchanged =
            extract_zip_artifact(&zip_path, &staging, Some(&digest), &test_context(false)).unwrap();
        assert!(unchanged.is_none());

        let (started, ready) = std::sync::mpsc::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        cleanup_in_background(move || {
            started.send(std::thread::current().id()).unwrap();
            blocked.recv_timeout(Duration::from_secs(5)).unwrap();
        });
        assert_ne!(
            ready.recv_timeout(Duration::from_secs(5)).unwrap(),
            std::thread::current().id()
        );
        instance.dispose();
        assert!(Path::new(&root).join("skill-2/SKILL.md").is_file());
        release.send(()).unwrap();
        wait_for_cleanup();
        assert!(!Path::new(&root).exists());
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
    }

    #[test]
    fn cancelled_extract_zip_removes_partial_and_unstarted_temp_dirs() {
        let outer = tempfile::tempdir().unwrap();
        let zip_path = outer.path().join("large.zip");
        let staging = outer.path().join("staging");
        fs::create_dir(&staging).unwrap();
        write_zip(&zip_path, 64, 512 * 1024);

        let pre_cancelled = extract_zip_artifact(&zip_path, &staging, None, &test_context(true))
            .err()
            .expect("pre-cancelled task must fail");
        assert_eq!(pre_cancelled.code, ErrorCode::Cancelled);
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);

        let token = CancellationToken::new();
        let canceller = token.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            canceller.cancel();
        });
        let context = OperationContext::new(token, Arc::new(|_| {}));
        let cancelled = extract_zip_artifact(&zip_path, &staging, None, &context)
            .err()
            .expect("mid-extraction cancellation must fail");
        handle.join().unwrap();
        assert_eq!(cancelled.code, ErrorCode::Cancelled);
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
    }
}
