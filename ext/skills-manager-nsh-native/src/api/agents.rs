use std::path::Path;

use nsh_core::prelude::*;

use crate::api::native::{app_state, js_error, run_short_blocking, run_task};
use crate::api::store::AgentRecordView;
use crate::core::agents::{config, paths, registry};
use crate::core::deploy;
use crate::core::deploy::common::{DeploymentOutcome, PendingInspection};
use crate::core::deploy::service::DeploymentScope;
use crate::core::deploy::service::ReleaseFailure;
use crate::core::model::DeployMode;
use crate::core::operations::OperationEvent;

/// Agent adapter metadata, inspection and configuration primitives.
#[module]
pub struct AgentsNative;

#[derive(Debug, JsObject)]
pub struct AgentAdapter {
    pub key: String,
    pub display_name: String,
    pub skills_dir: String,
    pub detection_dir: String,
    pub project_skills_dir: String,
}

/// A custom Agent's changes; an omitted field stays, null clears the project path.
#[derive(Debug, JsObject)]
#[prop(rename = "AgentPatch")]
pub struct AgentPatchFields {
    display_name: Option<String>,
    global_skills_path: Option<String>,
    project_skills_path: Option<String>,
}

#[derive(Debug, JsObject)]
pub struct AgentUpdateResult {
    pub agent: AgentRecordView,
    pub warnings: Vec<ReleaseFailure>,
}

#[derive(Debug, JsObject)]
pub struct AgentDeleteResult {
    pub warnings: Vec<ReleaseFailure>,
}

#[module]
impl AgentsNative {
    /// Sets or retracts one Skill deployment for a TSX-orchestrated operation task.
    pub async fn set_skill_deployment(
        agent_key: String,
        skill_id: String,
        enabled: bool,
        mode: DeployMode,
        scope: DeploymentScope,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<DeploymentOutcome, JsError> {
        let state = app_state().map_err(js_error)?;
        run_task(task_id, on_event, move |context| {
            let home = paths::home_directory()?;
            deploy::service::set(
                &state.store,
                &state.repo,
                &home,
                deploy::service::DeploymentRequest {
                    agent_key: &agent_key,
                    skill_id: &skill_id,
                    enabled,
                    mode: Some(mode),
                    scope,
                },
                &context,
            )
        })
        .await
    }

    /// Clears one dangling direct-child link in the Agent's current Skills directory.
    pub async fn clear_dangling_link(
        agent_key: String,
        scope: DeploymentScope,
        expected_root: String,
        dir_name: String,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<Option<String>, JsError> {
        let state = app_state().map_err(js_error)?;
        run_task(task_id, on_event, move |context| {
            let home = paths::home_directory()?;
            deploy::cleanup::clear_dangling_link(
                &state.store,
                &state.repo,
                &home,
                deploy::cleanup::ClearDanglingRequest {
                    agent_key: &agent_key,
                    scope,
                    expected_root: Path::new(&expected_root),
                    dir_name: &dir_name,
                },
                &context,
            )
        })
        .await
    }

    /// Returns the built-in Agent adapter table.
    pub fn adapters() -> Vec<AgentAdapter> {
        registry::FIRST_BATCH
            .iter()
            .map(|adapter| AgentAdapter {
                key: adapter.key.to_owned(),
                display_name: adapter.display_name.to_owned(),
                skills_dir: adapter.skills_dir.to_owned(),
                detection_dir: adapter.detection_dir.to_owned(),
                project_skills_dir: adapter.project_skills_dir.to_owned(),
            })
            .collect()
    }

    /// Inspects unfinished deployments for one Skills directory.
    pub async fn inspect_pending(
        root_path: String,
    ) -> std::result::Result<PendingInspection, JsError> {
        run_short_blocking(move || {
            let state = app_state()?;
            deploy::service::inspect_pending(&state.store, &state.repo, Path::new(&root_path))
        })
        .await
    }

    /// Creates a custom Agent.
    pub async fn create(
        draft: config::AgentDraft,
    ) -> std::result::Result<AgentRecordView, JsError> {
        run_short_blocking(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            config::create(&state.store, &state.repo, &home, draft)
                .map(|record| AgentRecordView::new(record, &home))
        })
        .await
    }

    /// Applies a patch to a custom Agent and releases the old Skills directory.
    pub async fn update(
        agent_key: String,
        patch: AgentPatchFields,
        clear_project_skills_path: bool,
    ) -> std::result::Result<AgentUpdateResult, JsError> {
        run_short_blocking(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let patch = config::AgentPatch {
                display_name: patch.display_name,
                global_skills_path: patch.global_skills_path,
                project_skills_path: if clear_project_skills_path {
                    Some(None)
                } else {
                    patch.project_skills_path.map(Some)
                },
            };
            let (agent, release) =
                config::update(&state.store, &state.repo, &home, &agent_key, patch)?;
            Ok(AgentUpdateResult {
                agent: AgentRecordView::new(agent, &home),
                warnings: release.failures,
            })
        })
        .await
    }

    /// Removes a custom Agent and releases its Skills directory.
    pub async fn delete(agent_key: String) -> std::result::Result<AgentDeleteResult, JsError> {
        run_short_blocking(move || {
            let state = app_state()?;
            let release = config::delete(&state.store, &state.repo, &agent_key)?;
            Ok(AgentDeleteResult {
                warnings: release.failures,
            })
        })
        .await
    }
}
