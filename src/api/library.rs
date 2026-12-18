use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::api::handles;
use crate::api::native::{app_state, js_error, operations, run_token_job};
use crate::core::error::AppError;
use crate::core::library::install;
use crate::core::model::{OperationProgress, SkillSource};

/// Atomic library commit primitives consumed by the TSX import and install flows.
#[module]
pub struct LibraryNative;

fn parse_source(value: JsonValue) -> Result<SkillSource, JsError> {
    serde_json::from_value(value).map_err(|error| {
        js_error(AppError::invalid_input(format!(
            "invalid skill source: {error}"
        )))
    })
}

fn parse_optional_source(value: Option<JsonValue>) -> Result<Option<SkillSource>, JsError> {
    value.map(parse_source).transpose()
}

fn parse_progress(value: JsonValue) -> Result<OperationProgress, JsError> {
    serde_json::from_value(value).map_err(|error| {
        js_error(AppError::invalid_input(format!(
            "invalid operation progress: {error}"
        )))
    })
}

fn parse_origin(value: JsonValue) -> Result<install::TakeoverOrigin, JsError> {
    serde_json::from_value(value).map_err(|error| {
        js_error(AppError::invalid_input(format!(
            "invalid takeover origin: {error}"
        )))
    })
}

#[derive(Serialize)]
struct CommittedSkill {
    skill: crate::core::model::InstalledSkill,
    reused: bool,
    updated: bool,
    unmanaged_copy: Option<String>,
}

impl From<install::CommitOutcome> for CommittedSkill {
    fn from(outcome: install::CommitOutcome) -> Self {
        Self {
            skill: outcome.skill,
            reused: outcome.reused,
            updated: outcome.updated,
            unmanaged_copy: outcome.unmanaged_copy,
        }
    }
}

#[module]
impl LibraryNative {
    /// Canonicalizes an install source and rejects duplicates before downloading.
    pub async fn prepare_install(
        source: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let source = parse_source(source)?;
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            install::prepare_install_source(&state.repo, &state.store, source, &context)
        })
        .await
    }

    /// Commits one staged skill into the library on the maintenance lane.
    pub async fn commit_prepared(
        handle_id: String,
        source: Option<JsonValue>,
        progress: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let source = parse_optional_source(source)?;
        let progress = parse_progress(progress)?;
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            let downloaded = handles::staged(&handle_id)?;
            let lane = context.on_maintenance_lane();
            let queue = operations();
            let outcome = queue.run_in_maintenance(move || {
                install::commit_prepared(
                    &state.repo,
                    &state.store,
                    &downloaded,
                    source,
                    &lane,
                    progress,
                )
            })?;
            Ok(CommittedSkill::from(outcome))
        })
        .await
    }

    /// Takes over one staged Agent candidate and records its deployment atomically.
    pub async fn commit_takeover(
        handle_id: String,
        origin: JsonValue,
        progress: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let origin = parse_origin(origin)?;
        let progress = parse_progress(progress)?;
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            let downloaded = handles::staged(&handle_id)?;
            let lane = context.on_maintenance_lane();
            let queue = operations();
            let outcome = queue.run_in_maintenance(move || {
                install::commit_takeover(
                    &state.repo,
                    &state.store,
                    &downloaded,
                    &origin,
                    &lane,
                    progress,
                )
            })?;
            Ok(CommittedSkill::from(outcome))
        })
        .await
    }
}
