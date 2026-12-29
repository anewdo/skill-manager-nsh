use std::sync::Arc;

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::api::fs::StagedSkill;
use crate::api::handles;
use crate::api::native::{
    app_state, js_error, run_blocking, run_blocking_silently, run_blocking_with_progress,
};
use crate::core::agents::paths;
use crate::core::error::AppError;
use crate::core::local_import::staging::stage_skill;
use crate::core::metadata::SkillMetadata;
use crate::core::model::SkillSource;
use crate::core::skill_path::safe_relative_path;
use crate::core::sources::github::common::GitIdentity;
use crate::core::sources::github::input as github_input;
use crate::core::sources::github::repository::prepare_download;
use crate::core::sources::github::snapshot::RepositorySnapshot;
use crate::core::sources::github::updates;

/// Snapshot-level GitHub primitives for URL import orchestration in TSX.
#[module]
pub struct GitNative;

#[derive(Serialize)]
struct SnapshotCandidate {
    path: String,
    metadata: Option<SkillMetadata>,
}

#[derive(Serialize)]
struct UrlSnapshotDiscovery {
    id: String,
    repository: String,
    git_ref: String,
    revision: String,
    candidates: Vec<SnapshotCandidate>,
}

#[derive(Serialize)]
struct UrlRootValidation {
    root: String,
    error: Option<AppError>,
}

#[derive(Serialize)]
struct GitRemoteTarget {
    url: String,
    reference: String,
    revision: String,
}

#[derive(Serialize)]
struct GitSnapshot {
    id: String,
    reference: String,
    revision: String,
}

#[derive(Serialize)]
struct SnapshotSkill {
    root: String,
    identity: GitIdentity,
}

#[derive(Serialize)]
struct SnapshotDownload {
    id: String,
    root: String,
    relative_root: String,
    revision: Option<String>,
    digest: Option<String>,
}

fn parse_source(value: JsonValue) -> Result<SkillSource, JsError> {
    serde_json::from_value(value).map_err(|error| {
        js_error(AppError::invalid_input(format!(
            "invalid skill source: {error}"
        )))
    })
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
        task_id: String,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_silently(task_id, move |context| {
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
            let payload = UrlSnapshotDiscovery {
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
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let roots = parse_roots(roots)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let snapshot = handles::snapshot(&snapshot_id)?;
            let proxy = state.store.settings()?.proxy;
            let results: Vec<UrlRootValidation> =
                match snapshot.validate_roots(&roots, &proxy, &context) {
                    Ok(results) => roots
                        .iter()
                        .zip(results)
                        .map(|(root, result)| UrlRootValidation {
                            root: root.clone(),
                            error: result.err(),
                        })
                        .collect(),
                    Err(error) => roots
                        .iter()
                        .map(|root| UrlRootValidation {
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
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let roots = parse_roots(roots)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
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
        task_id: String,
    ) -> std::result::Result<JsonValue, JsError> {
        let metadata = parse_metadata(metadata)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_silently(task_id, move |context| {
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
            let payload = StagedSkill {
                id: id.clone(),
                relative_root: downloaded.relative_root.clone(),
            };
            handles::insert_staged(id, Arc::new(downloaded));
            Ok(payload)
        })
        .await
    }

    /// Resolves the remote reference and revision of a GitHub source URL.
    pub async fn resolve_target(
        url: String,
        git_ref: Option<String>,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let network = state.store.settings()?.network();
            let target = updates::resolve_target(&url, git_ref.as_deref(), &network, &context)?;
            Ok(GitRemoteTarget {
                url: target.url,
                reference: target.reference,
                revision: target.revision,
            })
        })
        .await
    }

    /// Fetches one remote revision as a snapshot and keeps its checkout alive.
    pub async fn fetch_snapshot(
        url: String,
        reference: String,
        revision: String,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let network = state.store.settings()?.network();
            let mut snapshot = RepositorySnapshot::fetch(
                &state.repo.staging_dir(),
                &url,
                &revision,
                &network,
                &context,
            )?;
            snapshot.reference = reference.clone();
            let id = handles::new_id();
            let payload = GitSnapshot {
                id: id.clone(),
                reference,
                revision: snapshot.revision.clone(),
            };
            handles::insert_snapshot(id, Arc::new(snapshot));
            Ok(payload)
        })
        .await
    }

    /// Resolves one snapshot Skill root and its Git identity.
    pub async fn inspect_snapshot_skill(
        snapshot_id: String,
        source: JsonValue,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let source = parse_source(source)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let snapshot = handles::snapshot(&snapshot_id)?;
            let proxy = state.store.settings()?.proxy;
            let root = updates::skill_root(&snapshot, &source, &proxy, &context)?;
            let identity = snapshot.identity(&root, &proxy, &context)?;
            Ok(SnapshotSkill { root, identity })
        })
        .await
    }

    /// Downloads one resolved snapshot Skill into a staged handle.
    pub async fn stage_snapshot_skill(
        snapshot_id: String,
        root: String,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let snapshot = handles::snapshot(&snapshot_id)?;
            let proxy = state.store.settings()?.proxy;
            let downloaded = prepare_download(
                &snapshot,
                &root,
                &state.repo.staging_dir(),
                &proxy,
                &context,
            )?;
            let id = handles::new_id();
            let payload = SnapshotDownload {
                id: id.clone(),
                root: paths::display(&downloaded.skill_root),
                relative_root: downloaded.relative_root.clone(),
                revision: downloaded.revision.clone(),
                digest: downloaded.digest.clone(),
            };
            handles::insert_staged(id, Arc::new(downloaded));
            Ok(payload)
        })
        .await
    }

    /// Releases a snapshot download handle and its temporary directory.
    pub async fn release_snapshot_download(id: String) -> std::result::Result<(), JsError> {
        run_blocking(move || {
            handles::release_staged(&id);
            Ok(())
        })
        .await
    }

    /// Releases a snapshot handle and its checkout directory.
    pub async fn release_git_snapshot(snapshot_id: String) -> std::result::Result<(), JsError> {
        run_blocking(move || {
            handles::release_snapshot(&snapshot_id);
            Ok(())
        })
        .await
    }
}
