use nsh_core::{JsonValue, prelude::*};

use crate::api::native::{app_state, js_error, run_blocking, run_blocking_with_progress, to_json};
use crate::core::agents::paths;
use crate::core::error::AppError;
use crate::core::presets::service::{self as preset_service, PresetDeploymentRequest};

/// Preset CRUD, membership and deployment primitives.
#[module]
pub struct PresetsNative;

#[module]
impl PresetsNative {
    /// Returns every Preset with its members and enabled Targets.
    pub async fn list() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| {
            let state = app_state()?;
            preset_service::list_presets(&state.store)
        })
        .await
        .and_then(to_json)
    }

    /// Creates a Preset and returns it.
    pub async fn create(name: String) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || {
            let state = app_state()?;
            preset_service::create_preset(&state.store, &name)
        })
        .await
        .and_then(to_json)
    }

    /// Renames a Preset and returns it.
    pub async fn rename(id: String, name: String) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || {
            let state = app_state()?;
            preset_service::rename_preset(&state.store, &id, &name)
        })
        .await
        .and_then(to_json)
    }

    /// Removes a Preset. Deployments stay as they are.
    pub async fn delete(id: String) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || {
            let state = app_state()?;
            preset_service::delete_preset(&state.store, &id)?;
            Ok(())
        })
        .await
        .and_then(to_json)
    }

    /// Adds or removes one Skill from a Preset and syncs enabled Targets.
    pub async fn set_preset_skill(
        preset_id: String,
        skill_id: String,
        included: bool,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            preset_service::set_preset_membership(
                &state.store,
                &state.repo,
                &preset_id,
                &skill_id,
                included,
                &context,
            )
        })
        .await
    }

    /// Enables or disables one Preset for one Agent in one scope and syncs its members.
    pub async fn set_preset_deployment(
        agent_key: String,
        preset_id: String,
        enabled: bool,
        scope: JsonValue,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let scope = serde_json::from_value(scope).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid deployment scope: {error}"
            )))
        })?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let home = paths::home_directory()?;
            preset_service::set_preset_enabled(
                &state.store,
                &state.repo,
                &home,
                PresetDeploymentRequest {
                    agent_key: &agent_key,
                    preset_id: &preset_id,
                    scope,
                    enabled,
                },
                &context,
            )
        })
        .await
    }
}
