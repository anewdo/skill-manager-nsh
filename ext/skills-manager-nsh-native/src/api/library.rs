use std::path::PathBuf;

use nsh_core::element::Instance;
use nsh_core::prelude::*;

use crate::api::artifacts::{StagedSkill, take_staged_instance};
use crate::api::native::{app_state, js_error, run_blocking_with_progress};
use crate::core::library::{common, install, manage, update};
use crate::core::model::{
    DeletedItem, InstalledSkill, OperationProgress, SkillSource, UpdateConflictPolicy,
};
use crate::core::operations::OperationEvent;

/// Atomic library mutation primitives consumed by the TSX install and manage flows.
#[module]
pub struct LibraryNative;

/// Bridge form of a takeover origin (`PathBuf` fields are not `JsValue`).
#[derive(Debug, JsObject)]
#[prop(rename = "TakeoverOrigin")]
pub struct TakeoverOriginInput {
    pub agent_key: String,
    pub home: String,
    pub agent_root: String,
    pub source_root: String,
    pub source_dir_name: String,
}

#[module]
impl LibraryNative {
    /// Read-only check that canonicalizes an install source and rejects live duplicates.
    pub async fn validate_install_source(
        source: SkillSource,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<SkillSource, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            install::validate_install_source(&state.repo, &state.store, source, &context)
        })
        .await
    }

    /// Commits and consumes one staged skill into the library.
    pub async fn commit_prepared(
        staged: Instance<StagedSkill>,
        source: Option<SkillSource>,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<install::CommitOutcome, JsError> {
        let downloaded = take_staged_instance(&staged)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            install::commit_prepared(
                &state.repo,
                &state.store,
                downloaded.as_ref(),
                source,
                &context,
                commit_progress(),
            )
        })
        .await
    }

    /// Takes over and consumes one staged Agent candidate, recording its deployment atomically.
    pub async fn commit_takeover(
        staged: Instance<StagedSkill>,
        origin: TakeoverOriginInput,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<install::CommitOutcome, JsError> {
        let downloaded = take_staged_instance(&staged)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let origin = install::TakeoverOrigin {
                agent_key: origin.agent_key,
                home: PathBuf::from(origin.home),
                agent_root: PathBuf::from(origin.agent_root),
                source_root: PathBuf::from(origin.source_root),
                source_dir_name: origin.source_dir_name,
            };
            install::commit_takeover(
                &state.repo,
                &state.store,
                downloaded.as_ref(),
                &origin,
                &context,
                commit_progress(),
            )
        })
        .await
    }

    /// Renames one Skill atomically and returns its updated record.
    pub async fn rename_skill(
        id: String,
        new_name: String,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<InstalledSkill, JsError> {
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
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<DeletedItem, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            manage::delete_skill(&state.repo, &state.store, &id, confirm_modified, &context)
        })
        .await
    }

    /// Read-only check of local update preconditions returning the source to download.
    pub async fn validate_update(
        id: String,
        conflict_policy: UpdateConflictPolicy,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<update::ValidatedUpdate, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            update::validate_update(&state.repo, &state.store, &id, conflict_policy, &context)
        })
        .await
    }

    /// Replaces one Skill's files and record, reporting any unsynced copies.
    pub async fn commit_update(
        staged: Instance<StagedSkill>,
        id: String,
        expected_root_relpath: String,
        conflict_policy: UpdateConflictPolicy,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<update::UpdateOutcome, JsError> {
        let downloaded = take_staged_instance(&staged)?;
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            update::commit_update(
                &state.repo,
                &state.store,
                downloaded.as_ref(),
                update::UpdateCommit {
                    skill_id: id,
                    expected_root_relpath,
                    policy: conflict_policy,
                    progress: commit_progress(),
                },
                &context,
            )
        })
        .await
    }
}

fn commit_progress() -> OperationProgress {
    common::progress("installing", false)
}
