use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::api::handles;
use crate::api::native::{app_state, js_error, run_token_job};
use crate::core::error::AppError;
use crate::core::library::{install, manage, update};
use crate::core::model::{InstalledSkill, OperationProgress, SkillSource, UpdateConflictPolicy};

/// Atomic library mutation primitives consumed by the TSX install and manage flows.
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

fn parse_policy(value: &str) -> Result<UpdateConflictPolicy, JsError> {
    UpdateConflictPolicy::from_request(value).map_err(js_error)
}

#[derive(Serialize)]
struct CommittedSkill {
    skill: InstalledSkill,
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

#[derive(Serialize)]
struct PreparedUpdate {
    skill: InstalledSkill,
    source: SkillSource,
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

    /// Commits one staged skill into the library.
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
            let outcome = install::commit_prepared(
                &state.repo,
                &state.store,
                &downloaded,
                source,
                &context,
                progress,
            )?;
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
            let outcome = install::commit_takeover(
                &state.repo,
                &state.store,
                &downloaded,
                &origin,
                &context,
                progress,
            )?;
            Ok(CommittedSkill::from(outcome))
        })
        .await
    }

    /// Renames one Skill atomically and returns its updated record.
    pub async fn rename_skill(
        id: String,
        new_name: String,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            manage::rename_skill(&state.repo, &state.store, &id, &new_name, &context)
        })
        .await
    }

    /// Deletes one Skill atomically, retracting deployments first when needed.
    pub async fn delete_skill(
        id: String,
        confirm_modified: bool,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            manage::delete_skill(&state.repo, &state.store, &id, confirm_modified, &context)
        })
        .await
    }

    /// Checks local update preconditions and returns the canonical source to download.
    pub async fn prepare_update(
        id: String,
        conflict_policy: String,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let policy = parse_policy(&conflict_policy)?;
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            let prepared =
                update::prepare_update(&state.repo, &state.store, &id, policy, &context)?;
            Ok(PreparedUpdate {
                skill: prepared.skill,
                source: prepared.source,
            })
        })
        .await
    }

    /// Replaces one Skill's files and record with a staged download.
    pub async fn apply_prepared_update(
        handle_id: String,
        id: String,
        expected_root_relpath: String,
        conflict_policy: String,
        progress: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let policy = parse_policy(&conflict_policy)?;
        let progress = parse_progress(progress)?;
        let state = app_state().map_err(js_error)?;
        run_token_job(job_id, on_event, move |context| {
            let downloaded = handles::staged(&handle_id)?;
            update::apply_prepared_update(
                &state.repo,
                &state.store,
                &downloaded,
                update::UpdateCommit {
                    skill_id: id,
                    expected_root_relpath,
                    policy,
                    progress,
                },
                &context,
            )
        })
        .await
    }
}
