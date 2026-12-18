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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CandidateState {
    /// The app recorded this deployment for the Agent.
    Deployed,
    /// Nothing occupies the place; switching it on deploys the Skill.
    Available,
    /// A place taken by content the app does not manage, or a paused Agent.
    Blocked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeploymentCandidate {
    pub skill_id: String,
    pub display_name: String,
    pub state: CandidateState,
    /// How the Skill is deployed now; absent while it is not deployed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<DeployMode>,
    /// A structured reason for a blocked entry: `name_conflict`, `file_conflict`,
    /// `foreign_link`, `dangling_link`, `unreadable`, `special_file`,
    /// `skill_missing`, `name_taken` or `paused`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The path or link target behind a blocked or anomalous entry.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeploymentDrawer {
    pub agent_key: String,
    pub root_path: String,
    /// The Agent keeps a leftover site the app cannot judge; writes stay closed.
    pub paused: bool,
    pub notes: Vec<String>,
    pub candidates: Vec<DeploymentCandidate>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeploymentAgent {
    pub key: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SkillDeploymentSummary {
    pub skill_id: String,
    pub agents: Vec<DeploymentAgent>,
}

/// What a marker inspection found for one Agent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PendingInspection {
    pub paused: bool,
    pub notes: Vec<String>,
}
