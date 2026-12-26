use serde::Serialize;

use crate::core::error::AppError;

pub const MAX_PRESET_NAME_CHARS: usize = 60;

/// One Deploy Target a Preset is switched on for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PresetTargetView {
    pub id: String,
    pub scope: String,
    pub root_path: String,
    pub project_path: Option<String>,
    pub agent_keys: Vec<String>,
}

/// One Preset with its members and the Deploy Targets it is switched on for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PresetView {
    pub id: String,
    pub name: String,
    pub skill_ids: Vec<String>,
    pub enabled_targets: Vec<PresetTargetView>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One Skill a Preset sync could not deploy or retract.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PresetSkillFailure {
    pub agent_key: String,
    pub skill_id: String,
    pub skill_name: String,
    pub error: AppError,
}

/// The result of adding or removing one Skill from a Preset.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PresetSyncOutcome {
    pub preset_id: String,
    pub skill_id: String,
    pub included: bool,
    pub member_changed: bool,
    pub changed: u32,
    pub skipped: u32,
    pub failures: Vec<PresetSkillFailure>,
}

/// The result of switching one Preset on or off for one Agent.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PresetDeploymentOutcome {
    pub preset_id: String,
    pub agent_key: String,
    pub enabled: bool,
    pub changed: u32,
    pub skipped: u32,
    pub failures: Vec<PresetSkillFailure>,
}
