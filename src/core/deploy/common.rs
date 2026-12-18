use serde::Serialize;

use crate::core::model::DeployMode;

/// Reserved names inside a Skills root: a backup the app is about to delete.
pub const BACKUP_PREFIX: &str = ".skills-manager-backup-";

/// Prefix of a copy's staging directory beside its final path.
pub const STAGING_PREFIX: &str = ".skills-manager-staging-";

/// The name under a Skills root for a Skill in the library.
pub fn library_dir_name(root_relpath: &str) -> &str {
    root_relpath
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(root_relpath)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeploymentOutcome {
    pub agent_key: String,
    pub skill_id: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<DeployMode>,
    /// False when the entry was already in the requested state.
    pub changed: bool,
    /// A change that committed, followed by a cleanup that did not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning_path: Option<String>,
}

/// What a marker inspection found for one Agent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PendingInspection {
    pub paused: bool,
    pub notes: Vec<String>,
}
