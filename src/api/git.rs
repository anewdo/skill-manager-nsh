use std::sync::Arc;

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::api::handles;
use crate::api::native::{app_state, js_error, run_token_blocking, run_token_job, run_value};
use crate::core::error::AppError;
use crate::core::local_import::staging::stage_skill;
use crate::core::metadata::SkillMetadata;
use crate::core::skill_path::safe_relative_path;
use crate::core::sources::github::input as github_input;
use crate::core::sources::github::snapshot::RepositorySnapshot;

/// Snapshot-level GitHub primitives for URL import orchestration in TSX.
#[module]
pub struct GitNative;

#[derive(Serialize)]
struct SnapshotCandidate {
    path: String,
    metadata: Option<SkillMetadata>,
}

#[derive(Serialize)]
struct SnapshotDiscovery {
    id: String,
    repository: String,
    git_ref: String,
    revision: String,
    candidates: Vec<SnapshotCandidate>,
}

#[derive(Serialize)]
struct RootValidation {
    root: String,
    error: Option<AppError>,
}

#[derive(Serialize)]
struct StagedUrlSkill {
    id: String,
    relative_root: String,
}

fn parse_roots(value: JsonValue) -> Result<Vec<String>, JsError> {
    serde_json::from_value(value)
        .map_err(|error| js_error(AppError::invalid_input(format!("invalid roots: {error}"))))
}

fn parse_metadata(value: JsonValue) -> Result<SkillMetadata, JsError> {
    serde_json::from_value(value).map_err(|error| {
        js_error(AppError::invalid_input(format!(
            "invalid skill metadata: {error}"
        )))
    })
}

#[module]
impl GitNative {
    /// Parses a public GitHub URL, fetches a snapshot and keeps it for the session.
    pub async fn discover(
        input: String,
        job_id: String,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_token_blocking(job_id, move |context| {
            let parsed = github_input::parse(&input)?;
            let url = format!("https://github.com/{}.git", parsed.repository);
            let network = state.store.settings()?.network();
            let (snapshot, candidates) = RepositorySnapshot::discover(
                &state.repo.staging_dir(),
                &parsed,
                &url,
                &network,
                &context,
            )?;
            let id = handles::new_id();
            let payload = SnapshotDiscovery {
                id: id.clone(),
                repository: parsed.repository,
                git_ref: snapshot.reference.clone(),
                revision: snapshot.revision.clone(),
                candidates: candidates
                    .into_iter()
                    .map(|(path, metadata)| SnapshotCandidate { path, metadata })
                    .collect(),
            };
            handles::insert_snapshot(id, Arc::new(snapshot));
            Ok(payload)
        })
        .await
    }

    /// Validates selected paths against the snapshot tree before materializing.
    pub async fn validate_roots(
        snapshot_id: String,
        roots: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let roots = parse_roots(roots)?;
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            let snapshot = handles::snapshot(&snapshot_id)?;
            let proxy = state.store.settings()?.proxy;
            let results: Vec<RootValidation> =
                match snapshot.validate_roots(&roots, &proxy, &context) {
                    Ok(results) => roots
                        .iter()
                        .zip(results)
                        .map(|(root, result)| RootValidation {
                            root: root.clone(),
                            error: result.err(),
                        })
                        .collect(),
                    Err(error) => roots
                        .iter()
                        .map(|root| RootValidation {
                            root: root.clone(),
                            error: Some(error.clone()),
                        })
                        .collect(),
                };
            Ok(results)
        })
        .await
    }

    /// Materializes selected snapshot paths in the shared checkout.
    pub async fn materialize(
        snapshot_id: String,
        roots: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let roots = parse_roots(roots)?;
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            let snapshot = handles::snapshot(&snapshot_id)?;
            let proxy = state.store.settings()?.proxy;
            snapshot.materialize(&roots, &proxy, &context)?;
            Ok(())
        })
        .await
    }

    /// Stages one snapshot path with its revision and Git identity attached.
    pub async fn stage_skill(
        snapshot_id: String,
        root: String,
        metadata: JsonValue,
        job_id: String,
    ) -> std::result::Result<JsonValue, JsError> {
        let metadata = parse_metadata(metadata)?;
        let state = app_state().map_err(js_error)?;
        run_token_blocking(job_id, move |context| {
            let snapshot = handles::snapshot(&snapshot_id)?;
            let source_root = if root.is_empty() {
                snapshot.checkout.clone()
            } else {
                snapshot.checkout.join(safe_relative_path(&root)?)
            };
            let mut downloaded =
                stage_skill(&state.repo.staging_dir(), &source_root, &metadata, &context)?;
            let proxy = state.store.settings()?.proxy;
            downloaded.revision = Some(snapshot.revision.clone());
            downloaded.git_identity = Some(snapshot.identity(&root, &proxy, &context)?);
            let id = handles::new_id();
            let payload = StagedUrlSkill {
                id: id.clone(),
                relative_root: downloaded.relative_root.clone(),
            };
            handles::insert_staged(id, Arc::new(downloaded));
            Ok(payload)
        })
        .await
    }

    /// Releases a snapshot handle and its checkout directory.
    pub async fn release(snapshot_id: String) -> std::result::Result<(), JsError> {
        run_value(move || {
            handles::release_snapshot(&snapshot_id);
            Ok(())
        })
        .await
    }
}
