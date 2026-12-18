use std::path::Path;

use nsh_core::{JsonValue, prelude::*};

use crate::api::native::{app_state, js_error, run_json};
use crate::core::error::AppError;
use crate::core::model::Settings;

/// SQLite record access shared with the TSX layer.
#[module]
pub struct StoreNative;

#[module]
impl StoreNative {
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
