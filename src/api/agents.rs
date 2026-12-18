use std::collections::HashMap;

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;
use serde_json::json;

use crate::api::native::{app_state, js_error, operations, run_json};
use crate::core::agents::{config, paths, registry};
use crate::core::deploy;
use crate::core::error::AppError;

/// Agent adapter metadata, inspection and configuration primitives.
#[module]
pub struct AgentsNative;

#[derive(Serialize)]
pub struct AdapterInfo {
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
        run_json(|| {
            let adapters: Vec<AdapterInfo> = registry::FIRST_BATCH
                .iter()
                .map(|adapter| AdapterInfo {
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
    }

    /// Inspects unfinished deployments for the given Agents.
    pub async fn inspect_pending(
        agent_keys: Vec<String>,
    ) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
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
    }

    /// Opens the platform directory picker for a custom Agent's Skills directory.
    /// An empty answer means the user cancelled.
    pub async fn choose_directory() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            Ok(rfd::FileDialog::new()
                .pick_folder()
                .map(|path| paths::display(&path)))
        })
        .await
    }

    /// Creates a custom Agent on the maintenance lane.
    pub async fn create(draft: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let draft: config::AgentDraft = serde_json::from_value(draft).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid agent draft: {error}"
            )))
        })?;
        run_json(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let job_state = state.clone();
            let job_home = home.clone();
            operations().run_in_maintenance(move || {
                config::create(&job_state.store, &job_state.repo, &job_home, draft)
            })
        })
        .await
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
        run_json(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let job_state = state.clone();
            let job_home = home.clone();
            let job_key = agent_key.clone();
            let (agent, warnings) = operations().run_local(move |context| {
                let (agent, release) = config::update(
                    &job_state.store,
                    &job_state.repo,
                    &job_home,
                    &job_key,
                    patch,
                )?;
                if release.changed {
                    context.deployment_changed();
                }
                Ok((agent, release.failures))
            })?;
            Ok(json!({ "agent": agent, "warnings": warnings }))
        })
        .await
    }

    /// Removes a custom Agent and releases its Skills directory.
    pub async fn delete(agent_key: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            let job_state = state.clone();
            let job_key = agent_key.clone();
            let warnings = operations().run_local(move |context| {
                let release = config::delete(&job_state.store, &job_state.repo, &job_key)?;
                if release.changed {
                    context.deployment_changed();
                }
                Ok(release.failures)
            })?;
            Ok(json!({ "warnings": warnings }))
        })
        .await
    }
}
