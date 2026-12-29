use std::path::Path;

use nsh_core::{JsonValue, prelude::*};
use serde::{Deserialize, Serialize};

use crate::api::native::{app_state, js_error, run_blocking, to_json};
use crate::core::agents::paths;
use crate::core::error::{AppError, ErrorCode};
use crate::core::model::{AgentRecord, LocalState, Settings, UpdateState};
use crate::core::sources::github::common::GitVerification;
use crate::core::store::UpdateCheckRecord;

/// One Skill and Agent pair recorded as deployed.
#[derive(Serialize)]
pub struct SkillDeploymentPair {
    pub skill_id: String,
    pub agent_key: String,
}

/// A custom Agent record with the project Skills path its deployments resolve to.
#[derive(Serialize)]
pub(crate) struct AgentRecordView {
    #[serde(flatten)]
    record: AgentRecord,
    project_skills_relative: Option<String>,
}

impl AgentRecordView {
    pub(crate) fn new(record: AgentRecord, home: &Path) -> Self {
        let project_skills_relative = paths::project_skills_relative(
            Path::new(&record.global_skills_path),
            record.project_skills_path.as_deref(),
            home,
        )
        .ok();
        Self {
            record,
            project_skills_relative,
        }
    }
}

/// The Skill lineage an update check result is allowed to overwrite.
#[derive(Deserialize)]
struct UpdateCheckLineage {
    baseline_hash: Option<String>,
    source_key: Option<String>,
}

/// SQLite record access shared with the TSX layer.
#[module]
pub struct StoreNative;

#[module]
impl StoreNative {
    /// Returns every Skill record in listing order.
    pub async fn skills() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| app_state()?.store.list_skills())
            .await
            .and_then(to_json)
    }

    /// Reads one Skill record, or null when it does not exist.
    pub async fn skill(id: String) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || app_state()?.store.skill(&id))
            .await
            .and_then(to_json)
    }

    /// Updates one Skill's observed local state and returns its record.
    pub async fn update_skill_local_state(
        id: String,
        current_hash: Option<String>,
        local_state: String,
        updated_at: i64,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = LocalState::parse(&local_state).map_err(js_error)?;
        run_blocking(move || {
            let store = &app_state()?.store;
            store.update_local_state(&id, current_hash.as_deref(), state, updated_at)?;
            store
                .skill(&id)?
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "skill was not found"))
        })
        .await
        .and_then(to_json)
    }

    /// Reads one Skill's stored Git verification, or null when none exists.
    pub async fn git_verification(id: String) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || app_state()?.store.git_verification(&id))
            .await
            .and_then(to_json)
    }

    /// Records one update check result when the Skill still has the expected lineage.
    pub async fn update_update_check(
        id: String,
        expected: JsonValue,
        remote_revision: Option<String>,
        update_state: String,
        checked_at: i64,
        last_error: Option<String>,
        verification: Option<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let lineage: UpdateCheckLineage = serde_json::from_value(expected).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid update check lineage: {error}"
            )))
        })?;
        let state = UpdateState::parse(&update_state).map_err(js_error)?;
        let verification = verification
            .map(serde_json::from_value::<GitVerification>)
            .transpose()
            .map_err(|error| {
                js_error(AppError::invalid_input(format!(
                    "invalid git verification: {error}"
                )))
            })?;
        run_blocking(move || {
            app_state()?.store.update_update_check(&UpdateCheckRecord {
                id: &id,
                expected_baseline_hash: lineage.baseline_hash.as_deref(),
                expected_source_key: lineage.source_key.as_deref(),
                remote_revision: remote_revision.as_deref(),
                update_state: state,
                checked_at,
                last_error: last_error.as_deref(),
                verification: verification.as_ref(),
            })
        })
        .await
        .and_then(to_json)
    }

    /// Returns every Skill and Agent pair recorded as deployed.
    pub async fn deployment_pairs() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| {
            let pairs = app_state()?
                .store
                .deployment_summary()?
                .into_iter()
                .map(|(skill_id, agent_key)| SkillDeploymentPair {
                    skill_id,
                    agent_key,
                })
                .collect::<Vec<_>>();
            Ok(pairs)
        })
        .await
        .and_then(to_json)
    }

    /// Returns every custom Agent record.
    pub async fn agent_records() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let records = state.store.agent_records()?;
            Ok(records
                .into_iter()
                .map(|record| AgentRecordView::new(record, &home))
                .collect::<Vec<_>>())
        })
        .await
        .and_then(to_json)
    }

    /// Returns the deployment records rooted at one Skills directory.
    pub async fn deployments_for_root(root: String) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || {
            let state = app_state()?;
            state.store.deployments_for_root(Path::new(&root))
        })
        .await
        .and_then(to_json)
    }

    /// Reads the persisted application settings.
    pub async fn get_settings() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| app_state()?.store.settings())
            .await
            .and_then(to_json)
    }

    /// Replaces the persisted application settings.
    pub async fn save_settings(settings: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let settings: Settings = serde_json::from_value(settings).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid settings: {error}"
            )))
        })?;
        run_blocking(move || {
            let store = &app_state()?.store;
            store.save_settings(&settings)?;
            Ok(settings)
        })
        .await
        .and_then(to_json)
    }
}
