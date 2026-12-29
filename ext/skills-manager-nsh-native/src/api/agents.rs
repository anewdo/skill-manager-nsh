use std::collections::HashMap;

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;
use serde_json::json;

use crate::api::native::{app_state, js_error, run_blocking, to_json};
use crate::api::store::AgentRecordView;
use crate::core::agents::{config, paths, registry};
use crate::core::deploy;
use crate::core::error::AppError;

/// Agent adapter metadata, inspection and configuration primitives.
#[module]
pub struct AgentsNative;

#[derive(Serialize)]
pub struct AgentAdapter {
    pub key: &'static str,
    pub display_name: &'static str,
    pub skills_dir: &'static str,
    pub detection_dir: &'static str,
    pub project_skills_dir: &'static str,
}

#[module]
impl AgentsNative {
    /// Returns the built-in Agent adapter table.
    pub async fn adapters() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| {
            let adapters: Vec<AgentAdapter> = registry::FIRST_BATCH
                .iter()
                .map(|adapter| AgentAdapter {
                    key: adapter.key,
                    display_name: adapter.display_name,
                    skills_dir: adapter.skills_dir,
                    detection_dir: adapter.detection_dir,
                    project_skills_dir: adapter.project_skills_dir,
                })
                .collect();
            Ok(adapters)
        })
        .await
        .and_then(to_json)
    }

    /// Inspects unfinished deployments for the given Agents.
    pub async fn inspect_pending(
        agent_keys: Vec<String>,
    ) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || {
            let state = app_state()?;
            let mut inspections = HashMap::new();
            for key in agent_keys {
                inspections.insert(
                    key.clone(),
                    deploy::service::inspect_pending(&state.store, &state.repo, &key)?,
                );
            }
            Ok(inspections)
        })
        .await
        .and_then(to_json)
    }

    /// Opens the platform directory picker for a custom Agent's Skills directory.
    /// An empty answer means the user cancelled.
    pub async fn choose_directory() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| {
            Ok(rfd::FileDialog::new()
                .pick_folder()
                .map(|path| paths::display(&path)))
        })
        .await
        .and_then(to_json)
    }

    /// Creates a custom Agent.
    pub async fn create(draft: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let draft: config::AgentDraft = serde_json::from_value(draft).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid agent draft: {error}"
            )))
        })?;
        run_blocking(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            config::create(&state.store, &state.repo, &home, draft)
                .map(|record| AgentRecordView::new(record, &home))
        })
        .await
        .and_then(to_json)
    }

    /// Applies a patch to a custom Agent and releases the old Skills directory.
    pub async fn update(
        agent_key: String,
        patch: JsonValue,
    ) -> std::result::Result<JsonValue, JsError> {
        let patch: config::AgentPatch = serde_json::from_value(patch).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid agent patch: {error}"
            )))
        })?;
        run_blocking(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let (agent, release) =
                config::update(&state.store, &state.repo, &home, &agent_key, patch)?;
            Ok(json!({
                "agent": AgentRecordView::new(agent, &home),
                "warnings": release.failures,
            }))
        })
        .await
        .and_then(to_json)
    }

    /// Removes a custom Agent and releases its Skills directory.
    pub async fn delete(agent_key: String) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || {
            let state = app_state()?;
            let release = config::delete(&state.store, &state.repo, &agent_key)?;
            Ok(json!({ "warnings": release.failures }))
        })
        .await
        .and_then(to_json)
    }
}
