use std::collections::HashSet;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

use nsh_core::prelude::JsObject;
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsObject)]
pub struct DeploymentOutcome {
    pub agent_key: String,
    pub skill_id: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub mode: Option<DeployMode>,
    /// False when the entry was already in the requested state.
    pub changed: bool,
    /// A change that committed, followed by a cleanup that did not.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub warning_path: Option<String>,
}

/// What a marker inspection found for one Deploy Target.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, JsObject)]
pub struct PendingInspection {
    pub paused: bool,
    pub notes: Vec<String>,
}

static LIVE_PENDING: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn live_pending_set() -> &'static Mutex<HashSet<String>> {
    LIVE_PENDING.get_or_init(|| Mutex::new(HashSet::new()))
}

fn lock_live_pending() -> MutexGuard<'static, HashSet<String>> {
    live_pending_set()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// Tracks a pending marker owned by an in-flight worker in this process.
///
/// Dropping the guard removes the id, so any marker row still present afterwards
/// (crash, early return or leftover) is inspected as an interrupted write again.
pub struct LivePendingGuard {
    id: String,
}

impl Drop for LivePendingGuard {
    fn drop(&mut self) {
        lock_live_pending().remove(&self.id);
    }
}

pub fn track_live_pending(id: &str) -> LivePendingGuard {
    lock_live_pending().insert(id.to_owned());
    LivePendingGuard { id: id.to_owned() }
}

pub fn is_live_pending(id: &str) -> bool {
    lock_live_pending().contains(id)
}
