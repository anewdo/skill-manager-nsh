use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::api::handles;
use crate::api::native::{app_state, js_error, run_blocking_with_progress};
use crate::core::deploy::service::CopySyncFailure;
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
struct CommitOutcome {
    skill: InstalledSkill,
    reused: bool,
    updated: bool,
    unmanaged_copy: Option<String>,
    copy_failures: Vec<CopySyncFailure>,
}

impl From<install::CommitOutcome> for CommitOutcome {
    fn from(outcome: install::CommitOutcome) -> Self {
        Self {
            skill: outcome.skill,
            reused: outcome.reused,
            updated: outcome.updated,
            unmanaged_copy: outcome.unmanaged_copy,
            copy_failures: outcome.copy_failures,
        }
    }
}

#[derive(Serialize)]
struct ValidatedUpdate {
    skill: InstalledSkill,
    source: SkillSource,
}

#[module]
impl LibraryNative {
    /// Read-only check that canonicalizes an install source and rejects live duplicates.
    pub async fn validate_install_source(
        source: JsonValue,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let source = parse_source(source)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            install::validate_install_source(&state.repo, &state.store, source, &context)
        })
        .await
    }

    /// Commits one staged skill into the library.
    pub async fn commit_prepared(
        handle_id: String,
        source: Option<JsonValue>,
        progress: JsonValue,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let source = parse_optional_source(source)?;
        let progress = parse_progress(progress)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let downloaded = handles::staged(&handle_id)?;
            let outcome = install::commit_prepared(
                &state.repo,
                &state.store,
                &downloaded,
                source,
                &context,
                progress,
            )?;
            Ok(CommitOutcome::from(outcome))
        })
        .await
    }

    /// Takes over one staged Agent candidate and records its deployment atomically.
    pub async fn commit_takeover(
        handle_id: String,
        origin: JsonValue,
        progress: JsonValue,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let origin = parse_origin(origin)?;
        let progress = parse_progress(progress)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let downloaded = handles::staged(&handle_id)?;
            let outcome = install::commit_takeover(
                &state.repo,
                &state.store,
                &downloaded,
                &origin,
                &context,
                progress,
            )?;
            Ok(CommitOutcome::from(outcome))
        })
        .await
    }

    /// Renames one Skill atomically and returns its updated record.
    pub async fn rename_skill(
        id: String,
        new_name: String,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            manage::rename_skill(&state.repo, &state.store, &id, &new_name, &context)
        })
        .await
    }

    /// Deletes one Skill, retracting deployments first; leftover cleanup is a warning.
    pub async fn delete_skill(
        id: String,
        confirm_modified: bool,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            manage::delete_skill(&state.repo, &state.store, &id, confirm_modified, &context)
        })
        .await
    }

    /// Read-only check of local update preconditions returning the source to download.
    pub async fn validate_update(
        id: String,
        conflict_policy: String,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let policy = parse_policy(&conflict_policy)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let validated =
                update::validate_update(&state.repo, &state.store, &id, policy, &context)?;
            Ok(ValidatedUpdate {
                skill: validated.skill,
                source: validated.source,
            })
        })
        .await
    }

    /// Replaces one Skill's files and record, reporting any unsynced copies.
    pub async fn commit_update(
        handle_id: String,
        id: String,
        expected_root_relpath: String,
        conflict_policy: String,
        progress: JsonValue,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let policy = parse_policy(&conflict_policy)?;
        let progress = parse_progress(progress)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let downloaded = handles::staged(&handle_id)?;
            update::commit_update(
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
