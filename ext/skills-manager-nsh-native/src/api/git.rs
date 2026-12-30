use std::path::PathBuf;

use nsh_core::element::Instance;
use nsh_core::prelude::*;

use crate::api::artifacts::{RepositorySnapshot, SnapshotCandidate, StagedSkill, snapshot_core_of};
use crate::api::native::{app_state, js_error, run_blocking_silently, run_blocking_with_progress};
use crate::core::error::AppError;
use crate::core::local_import::staging::stage_skill;
use crate::core::metadata::SkillMetadata;
use crate::core::model::SkillSource;
use crate::core::operations::OperationEvent;
use crate::core::skill_path::safe_relative_path;
use crate::core::sources::github::common::GitIdentity;
use crate::core::sources::github::input as github_input;
use crate::core::sources::github::repository::prepare_download;
use crate::core::sources::github::snapshot::RepositorySnapshot as CoreRepositorySnapshot;
use crate::core::sources::github::updates;

/// Snapshot-level GitHub primitives for URL import orchestration in TSX.
#[module]
pub struct GitNative;

#[derive(Debug, JsObject)]
pub struct UrlRootValidation {
    pub root: String,
    #[prop(nullable)]
    pub error: Option<AppError>,
}

#[derive(Debug, JsObject)]
pub struct GitRemoteTarget {
    pub url: String,
    pub reference: String,
    pub revision: String,
}

#[derive(Debug, JsObject)]
pub struct SnapshotSkill {
    pub root: String,
    pub identity: GitIdentity,
}

#[module]
impl GitNative {
    /// Parses a public GitHub URL and fetches a snapshot owned by the returned instance.
    pub async fn discover(
        input: String,
        task_id: String,
    ) -> std::result::Result<RepositorySnapshot, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_silently(task_id, move |context| {
            let parsed = github_input::parse(&input)?;
            let url = format!("https://github.com/{}.git", parsed.repository);
            let network = state.store.settings()?.network();
            let (snapshot, candidates) = CoreRepositorySnapshot::discover(
                &state.repo.staging_dir(),
                &parsed,
                &url,
                &network,
                &context,
            )?;
            Ok(RepositorySnapshot::new(
                snapshot,
                parsed.repository,
                candidates
                    .into_iter()
                    .map(|(path, metadata)| SnapshotCandidate { path, metadata })
                    .collect(),
            ))
        })
        .await
    }

    /// Validates selected paths against the snapshot tree before materializing.
    pub async fn validate_roots(
        snapshot: Instance<RepositorySnapshot>,
        roots: Vec<String>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<Vec<UrlRootValidation>, JsError> {
        let snapshot = snapshot_core_of(&snapshot)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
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
        snapshot: Instance<RepositorySnapshot>,
        roots: Vec<String>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<(), JsError> {
        let snapshot = snapshot_core_of(&snapshot)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let proxy = state.store.settings()?.proxy;
            snapshot.materialize(&roots, &proxy, &context)
        })
        .await
    }

    /// Stages one snapshot path with its revision and Git identity attached.
    pub async fn stage_skill(
        snapshot: Instance<RepositorySnapshot>,
        root: String,
        metadata: SkillMetadata,
        task_id: String,
    ) -> std::result::Result<StagedSkill, JsError> {
        let snapshot = snapshot_core_of(&snapshot)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_silently(task_id, move |context| {
            let source_root: PathBuf = if root.is_empty() {
                snapshot.checkout.clone()
            } else {
                snapshot.checkout.join(safe_relative_path(&root)?)
            };
            let mut downloaded =
                stage_skill(&state.repo.staging_dir(), &source_root, &metadata, &context)?;
            let proxy = state.store.settings()?.proxy;
            downloaded.revision = Some(snapshot.revision.clone());
            downloaded.git_identity = Some(snapshot.identity(&root, &proxy, &context)?);
            Ok(StagedSkill::from_downloaded(downloaded, None))
        })
        .await
    }

    /// Resolves the remote reference and revision of a GitHub source URL.
    pub async fn resolve_target(
        url: String,
        git_ref: Option<String>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<GitRemoteTarget, JsError> {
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

    /// Fetches one remote revision as a snapshot owned by the returned instance.
    pub async fn fetch_snapshot(
        url: String,
        reference: String,
        revision: String,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<RepositorySnapshot, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let network = state.store.settings()?.network();
            let mut snapshot = CoreRepositorySnapshot::fetch(
                &state.repo.staging_dir(),
                &url,
                &revision,
                &network,
                &context,
            )?;
            snapshot.reference = reference;
            Ok(RepositorySnapshot::new(snapshot, String::new(), Vec::new()))
        })
        .await
    }

    /// Resolves one snapshot Skill root and its Git identity.
    pub async fn inspect_snapshot_skill(
        snapshot: Instance<RepositorySnapshot>,
        source: SkillSource,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<SnapshotSkill, JsError> {
        let snapshot = snapshot_core_of(&snapshot)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let proxy = state.store.settings()?.proxy;
            let root = updates::skill_root(&snapshot, &source, &proxy, &context)?;
            let identity = snapshot.identity(&root, &proxy, &context)?;
            Ok(SnapshotSkill { root, identity })
        })
        .await
    }

    /// Downloads one resolved snapshot Skill into a staged instance.
    pub async fn stage_snapshot_skill(
        snapshot: Instance<RepositorySnapshot>,
        root: String,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<StagedSkill, JsError> {
        let snapshot = snapshot_core_of(&snapshot)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let proxy = state.store.settings()?.proxy;
            let downloaded = prepare_download(
                &snapshot,
                &root,
                &state.repo.staging_dir(),
                &proxy,
                &context,
            )?;
            Ok(StagedSkill::from_downloaded(downloaded, None))
        })
        .await
    }
}
