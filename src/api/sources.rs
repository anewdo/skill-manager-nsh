use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::api::native::{app_state, js_error, run_json, run_value};
use crate::core::agents::paths;
use crate::core::error::AppError;
use crate::core::model::SkillSource;
use crate::core::sources::common::{
    DownloadedSkill, SilentObserver, canonical_source, download as download_source,
};

/// Remote Skill downloads kept alive for the TSX layer to read and release.
#[module]
pub struct SourcesNative;

#[derive(Serialize)]
pub struct DownloadedSource {
    pub id: String,
    pub source: SkillSource,
    pub root: String,
    pub relative_root: String,
    pub revision: Option<String>,
    pub digest: Option<String>,
}

static DOWNLOADS: OnceLock<Mutex<HashMap<String, DownloadedSkill>>> = OnceLock::new();

fn downloads() -> &'static Mutex<HashMap<String, DownloadedSkill>> {
    DOWNLOADS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

#[module]
impl SourcesNative {
    /// Downloads a remote Skill source and keeps its files until released.
    pub async fn download(source: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let source: SkillSource = serde_json::from_value(source).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid skill source: {error}"
            )))
        })?;
        run_json(move || {
            let state = app_state()?;
            let source = canonical_source(source)?;
            let network = state.store.settings()?.network();
            let downloaded = download_source(&state.repo, &source, &network, &SilentObserver)?;
            let id = uuid::Uuid::new_v4().simple().to_string();
            let payload = DownloadedSource {
                id: id.clone(),
                source,
                root: paths::display(&downloaded.skill_root),
                relative_root: downloaded.relative_root.clone(),
                revision: downloaded.revision.clone(),
                digest: downloaded.digest.clone(),
            };
            lock(downloads()).insert(id, downloaded);
            Ok(payload)
        })
        .await
    }

    /// Releases a downloaded Skill and removes its temporary files.
    pub async fn release(id: String) -> std::result::Result<(), JsError> {
        run_value(move || {
            let removed = lock(downloads()).remove(&id);
            drop(removed);
            Ok(())
        })
        .await
    }
}
