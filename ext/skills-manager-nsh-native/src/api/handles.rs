use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::local_import::common::ArchiveDir;
use crate::core::sources::common::DownloadedSkill;
use crate::core::sources::github::snapshot::RepositorySnapshot;

struct Handles {
    staged: HashMap<String, Arc<DownloadedSkill>>,
    archives: HashMap<String, ArchiveDir>,
    snapshots: HashMap<String, Arc<RepositorySnapshot>>,
}

static HANDLES: OnceLock<Mutex<Handles>> = OnceLock::new();

fn handles() -> &'static Mutex<Handles> {
    HANDLES.get_or_init(|| {
        Mutex::new(Handles {
            staged: HashMap::new(),
            archives: HashMap::new(),
            snapshots: HashMap::new(),
        })
    })
}

fn lock() -> MutexGuard<'static, Handles> {
    handles()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub fn insert_staged(id: String, skill: Arc<DownloadedSkill>) {
    lock().staged.insert(id, skill);
}

pub fn staged(id: &str) -> Result<Arc<DownloadedSkill>> {
    lock()
        .staged
        .get(id)
        .cloned()
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "staged skill was not found"))
}

pub fn release_staged(id: &str) {
    drop(lock().staged.remove(id));
}

pub fn insert_archive(id: String, archive: ArchiveDir) {
    lock().archives.insert(id, archive);
}

pub fn release_archive(id: &str) {
    drop(lock().archives.remove(id));
}

pub fn insert_snapshot(id: String, snapshot: Arc<RepositorySnapshot>) {
    lock().snapshots.insert(id, snapshot);
}

pub fn snapshot(id: &str) -> Result<Arc<RepositorySnapshot>> {
    lock()
        .snapshots
        .get(id)
        .cloned()
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "snapshot was not found"))
}

pub fn release_snapshot(id: &str) {
    drop(lock().snapshots.remove(id));
}

/// Drops every staged artifact, archive and snapshot during application shutdown.
pub fn release_all() {
    let mut handles = lock();
    handles.staged.clear();
    handles.archives.clear();
    handles.snapshots.clear();
}
