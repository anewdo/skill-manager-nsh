use std::path::Path;

use nsh_core::prelude::*;

use crate::api::native::{app_state, run_short_blocking};
use crate::core::agents::paths;
use crate::core::central_repo::CentralRepo;
use crate::core::error::{AppError, ErrorCode};
use crate::core::model::{
    AgentDeploymentRecord, AgentRecord, InstalledSkill, LocalState, Settings, UpdateState,
};
use crate::core::sources::github::common::GitVerification;
use crate::core::storage;
use crate::core::store::UpdateCheckRecord;

/// One Skill and Agent pair recorded as deployed.
#[derive(Debug, JsObject)]
pub struct SkillDeploymentPair {
    pub skill_id: String,
    pub agent_key: String,
}

/// A custom Agent record with the project Skills path its deployments resolve to.
#[derive(Debug, JsObject)]
#[prop(rename = "AgentRecord")]
pub(crate) struct AgentRecordView {
    pub key: String,
    pub display_name: String,
    pub global_skills_path: String,
    #[prop(nullable)]
    pub project_skills_path: Option<String>,
    #[prop(nullable)]
    pub project_skills_relative: Option<String>,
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
            key: record.key,
            display_name: record.display_name,
            global_skills_path: record.global_skills_path,
            project_skills_path: record.project_skills_path,
            project_skills_relative,
        }
    }
}

/// The Skill lineage an update check result is allowed to overwrite.
#[derive(Debug, JsObject)]
pub struct UpdateCheckLineage {
    pub baseline_hash: Option<String>,
    pub source_key: Option<String>,
}

#[derive(Debug, JsObject)]
pub struct DataDirectory {
    pub current: String,
    #[prop(nullable)]
    pub pending: Option<String>,
    pub relink_pending: bool,
}

/// SQLite record access shared with the TSX layer.
#[module]
pub struct StoreNative;

#[module]
impl StoreNative {
    /// Opens the library and completes pending moves before any page starts.
    pub async fn open_data_directory() -> std::result::Result<DataDirectory, JsError> {
        run_short_blocking(|| {
            let state = app_state()?;
            Ok(DataDirectory {
                current: paths::display(state.repo.root()),
                pending: state.pending.as_deref().map(paths::display),
                relink_pending: state.relink_pending,
            })
        })
        .await
    }

    /// Schedules a move on the next startup, or cancels it when no path is given.
    pub async fn schedule_data_directory(
        target: Option<String>,
    ) -> std::result::Result<Option<String>, JsError> {
        run_short_blocking(move || {
            let state = app_state()?;
            let base = CentralRepo::default_location()?;
            let pending = storage::schedule(
                base.root(),
                &state.repo,
                &state.store,
                target.as_deref().map(Path::new),
            )?;
            Ok(pending.as_deref().map(paths::display))
        })
        .await
    }

    /// Returns every Skill record in listing order.
    pub async fn skills() -> std::result::Result<Vec<InstalledSkill>, JsError> {
        run_short_blocking(|| app_state()?.store.list_skills()).await
    }

    /// Reads one Skill record, or null when it does not exist.
    pub async fn skill(id: String) -> std::result::Result<Option<InstalledSkill>, JsError> {
        run_short_blocking(move || app_state()?.store.skill(&id)).await
    }

    /// Updates one Skill's observed local state and returns its record.
    pub async fn update_skill_local_state(
        id: String,
        current_hash: Option<String>,
        local_state: LocalState,
        updated_at: i64,
    ) -> std::result::Result<InstalledSkill, JsError> {
        run_short_blocking(move || {
            let store = &app_state()?.store;
            store.update_local_state(&id, current_hash.as_deref(), local_state, updated_at)?;
            store
                .skill(&id)?
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "skill was not found"))
        })
        .await
    }

    /// Reads one Skill's stored Git verification, or null when none exists.
    pub async fn git_verification(
        id: String,
    ) -> std::result::Result<Option<GitVerification>, JsError> {
        run_short_blocking(move || app_state()?.store.git_verification(&id)).await
    }

    /// Records one update check result when the Skill still has the expected lineage.
    pub async fn update_update_check(
        id: String,
        expected: UpdateCheckLineage,
        remote_revision: Option<String>,
        update_state: UpdateState,
        checked_at: i64,
        last_error: Option<String>,
        verification: Option<GitVerification>,
    ) -> std::result::Result<bool, JsError> {
        run_short_blocking(move || {
            app_state()?.store.update_update_check(&UpdateCheckRecord {
                id: &id,
                expected_baseline_hash: expected.baseline_hash.as_deref(),
                expected_source_key: expected.source_key.as_deref(),
                remote_revision: remote_revision.as_deref(),
                update_state,
                checked_at,
                last_error: last_error.as_deref(),
                verification: verification.as_ref(),
            })
        })
        .await
    }

    /// Returns every Skill and Agent pair recorded as deployed.
    pub async fn deployment_pairs() -> std::result::Result<Vec<SkillDeploymentPair>, JsError> {
        run_short_blocking(|| {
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
    }

    /// Returns every custom Agent record.
    pub async fn agent_records() -> std::result::Result<Vec<AgentRecordView>, JsError> {
        run_short_blocking(|| {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let records = state.store.agent_records()?;
            Ok(records
                .into_iter()
                .map(|record| AgentRecordView::new(record, &home))
                .collect::<Vec<_>>())
        })
        .await
    }

    /// Returns the deployment records rooted at one Skills directory.
    pub async fn deployments_for_root(
        root: String,
    ) -> std::result::Result<Vec<AgentDeploymentRecord>, JsError> {
        run_short_blocking(move || {
            let state = app_state()?;
            state.store.deployments_for_root(Path::new(&root))
        })
        .await
    }

    /// Reads the persisted application settings.
    pub async fn get_settings() -> std::result::Result<Settings, JsError> {
        run_short_blocking(|| app_state()?.store.settings()).await
    }

    /// Replaces the persisted application settings.
    pub async fn save_settings(settings: Settings) -> std::result::Result<Settings, JsError> {
        run_short_blocking(move || {
            let store = &app_state()?.store;
            store.save_settings(&settings)?;
            Ok(settings)
        })
        .await
    }
}
