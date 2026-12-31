use nsh_core::element::Instance;
use nsh_core::prelude::*;

use crate::api::artifacts::{
    PreparedUrlRoot, RepositorySnapshot, SnapshotCandidate, StagedSkill, snapshot_core_of,
};
use crate::api::native::{app_state, js_error, run_task};
use crate::core::model::SkillSource;
use crate::core::operations::OperationEvent;
use crate::core::sources::github::common::GitIdentity;
use crate::core::sources::github::input as github_input;
use crate::core::sources::github::repository::{download_into_staging, prepare_roots};
use crate::core::sources::github::snapshot::RepositorySnapshot as CoreRepositorySnapshot;
use crate::core::sources::github::updates;

/// Snapshot-level GitHub primitives for URL import orchestration in TSX.
#[module]
pub struct GitNative;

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
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<RepositorySnapshot, JsError> {
        let state = app_state().map_err(js_error)?;
        run_task(task_id, on_event, move |context| {
            let parsed = github_input::parse(&input)?;
            let url = format!("https://github.com/{}.git", parsed.repository);
            let network = state.store.settings()?.network();
            let (snapshot, candidates, reference) = CoreRepositorySnapshot::discover(
                &state.repo.staging_dir(),
                &parsed,
                &url,
                &network,
                &context,
            )?;
            Ok(RepositorySnapshot::new(
                snapshot,
                parsed.repository.clone(),
                candidates
                    .into_iter()
                    .map(|(path, metadata)| {
                        let source =
                            github_input::source(&parsed.repository, reference.as_deref(), &path);
                        let (source, source_error) = match source {
                            Ok(source) => (Some(source), None),
                            Err(error) => (None, Some(error)),
                        };
                        SnapshotCandidate {
                            path,
                            metadata,
                            source,
                            source_error,
                        }
                    })
                    .collect(),
            ))
        })
        .await
    }

    /// Validates selected roots against one tree read, prefetches their blobs
    /// once, and stages each root in isolation with per-root results. `commit` on
    /// each staged instance happens later under the TSX write lock.
    pub async fn prepare_roots(
        snapshot: Instance<RepositorySnapshot>,
        roots: Vec<String>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<Vec<Instance<PreparedUrlRoot>>, JsError> {
        let snapshot_core = snapshot_core_of(&snapshot)?;
        let sources = snapshot
            .with(|snapshot| snapshot.sources_for_roots(&roots))
            .map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        let prepared = run_task(task_id, on_event, move |context| {
            let network = state.store.settings()?.network();
            snapshot_core.refresh_network(&network, &context)?;
            prepare_roots(
                &snapshot_core,
                &roots,
                &state.repo.staging_dir(),
                &network.proxy,
                &context,
            )
        })
        .await?;
        // Wrap native instances into JS class instances back on the engine thread.
        Ok(prepared
            .into_iter()
            .zip(sources)
            .map(|(item, source)| match item.result {
                Ok(downloaded) => PreparedUrlRoot::with_staged(
                    item.root,
                    StagedSkill::from_downloaded(downloaded, Some(source)),
                ),
                Err(error) => PreparedUrlRoot::failed(item.root, error),
            })
            .map(Instance::new)
            .collect())
    }

    /// Resolves the remote reference and revision of a GitHub source URL.
    pub async fn resolve_target(
        url: String,
        git_ref: Option<String>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<GitRemoteTarget, JsError> {
        let state = app_state().map_err(js_error)?;
        run_task(task_id, on_event, move |context| {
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
        run_task(task_id, on_event, move |context| {
            context.check_cancelled()?;
            crate::core::sources::github::snapshot::validate_revision(&revision)?;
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

    /// Resolves one snapshot Skill root and its Git identity, trying `known_root`
    /// with a pure `ls-tree` lookup before falling back to a candidate scan.
    pub async fn inspect_snapshot_skill(
        snapshot: Instance<RepositorySnapshot>,
        source: SkillSource,
        known_root: Option<String>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<SnapshotSkill, JsError> {
        let snapshot = snapshot_core_of(&snapshot)?;
        let state = app_state().map_err(js_error)?;
        run_task(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let network = state.store.settings()?.network();
            snapshot.refresh_network(&network, &context)?;
            let (root, identity) = updates::inspect_skill(
                &snapshot,
                &source,
                known_root.as_deref(),
                &network.proxy,
                &context,
            )?;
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
        run_task(task_id, on_event, move |context| {
            context.check_cancelled()?;
            let network = state.store.settings()?.network();
            snapshot.refresh_network(&network, &context)?;
            let downloaded = download_into_staging(
                &snapshot,
                &root,
                &state.repo.staging_dir(),
                &network.proxy,
                &context,
            )?;
            Ok(StagedSkill::from_downloaded(downloaded, None))
        })
        .await
    }
}
