use std::path::Path;

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::api::native::{app_state, js_error, run_json};
use crate::core::error::{AppError, ErrorCode};
use crate::core::model::{LocalState, Settings};

/// One Skill and Agent pair recorded as deployed.
#[derive(Serialize)]
pub struct DeploymentPair {
    pub skill_id: String,
    pub agent_key: String,
}

/// SQLite record access shared with the TSX layer.
#[module]
pub struct StoreNative;

#[module]
impl StoreNative {
    /// Returns every Skill record in listing order.
    pub async fn skills() -> std::result::Result<JsonValue, JsError> {
        run_json(|| app_state()?.store.list_skills()).await
    }

    /// Reads one Skill record, or null when it does not exist.
    pub async fn skill(id: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || app_state()?.store.skill(&id)).await
    }

    /// Reads the Skill record installed from one source key, or null.
    pub async fn skill_by_source(source_key: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || app_state()?.store.skill_by_source(&source_key)).await
    }

    /// Updates one Skill's observed local state and returns its record.
    pub async fn update_skill_local_state(
        id: String,
        current_hash: Option<String>,
        local_state: String,
        updated_at: i64,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = LocalState::parse(&local_state).map_err(js_error)?;
        run_json(move || {
            let store = &app_state()?.store;
            store.update_local_state(&id, current_hash.as_deref(), state, updated_at)?;
            store
                .skill(&id)?
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "skill was not found"))
        })
        .await
    }

    /// Returns every Skill and Agent pair recorded as deployed.
    pub async fn deployment_pairs() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            let pairs = app_state()?
                .store
                .deployment_summary()?
                .into_iter()
                .map(|(skill_id, agent_key)| DeploymentPair {
                    skill_id,
                    agent_key,
                })
                .collect::<Vec<_>>();
            Ok(pairs)
        })
        .await
    }

    /// Returns every custom Agent record.
    pub async fn agent_records() -> std::result::Result<JsonValue, JsError> {
        run_json(|| app_state()?.store.agent_records()).await
    }

    /// Returns the deployment records rooted at one Skills directory.
    pub async fn deployments_for_root(root: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            state.store.deployments_for_root(Path::new(&root))
        })
        .await
    }

    /// Reads the persisted application settings.
    pub async fn get_settings() -> std::result::Result<JsonValue, JsError> {
        run_json(|| app_state()?.store.settings()).await
    }

    /// Replaces the persisted application settings.
    pub async fn save_settings(settings: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let settings: Settings = serde_json::from_value(settings).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid settings: {error}"
            )))
        })?;
        run_json(move || {
            let store = &app_state()?.store;
            store.save_settings(&settings)?;
            Ok(settings)
        })
        .await
    }
}
