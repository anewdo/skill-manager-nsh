use std::sync::Arc;

use nsh_core::prelude::*;

use crate::api::handles;
use crate::api::native::{app_state, js_error, run_blocking, run_blocking_with_progress};
use crate::core::agents::paths;
use crate::core::model::SkillSource;
use crate::core::operations::OperationEvent;
use crate::core::sources::common::{canonical_source, download as download_source};

/// Remote Skill downloads kept alive for the TSX layer to read and release.
#[module]
pub struct SourcesNative;

#[derive(Debug, JsObject)]
pub struct DownloadedSource {
    pub id: String,
    pub source: SkillSource,
    pub root: String,
    pub relative_root: String,
    #[prop(nullable)]
    pub revision: Option<String>,
    #[prop(nullable)]
    pub digest: Option<String>,
}

#[module]
impl SourcesNative {
    /// Validates a stored source and returns its canonical form.
    pub async fn canonicalize(source: SkillSource) -> std::result::Result<SkillSource, JsError> {
        run_blocking(move || canonical_source(source)).await
    }

    /// Downloads a remote Skill source and keeps its files until released.
    pub async fn download(
        source: SkillSource,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<DownloadedSource, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let source = canonical_source(source)?;
            let network = state.store.settings()?.network();
            let downloaded = download_source(&state.repo, &source, &network, &context)?;
            let id = handles::new_id();
            let payload = DownloadedSource {
                id: id.clone(),
                source,
                root: paths::display(&downloaded.skill_root),
                relative_root: downloaded.relative_root.clone(),
                revision: downloaded.revision.clone(),
                digest: downloaded.digest.clone(),
            };
            handles::insert_staged(id, Arc::new(downloaded));
            Ok(payload)
        })
        .await
    }

    /// Releases a downloaded Skill and removes its temporary files.
    pub async fn release_downloaded_source(id: String) -> std::result::Result<(), JsError> {
        run_blocking(move || {
            handles::release_staged(&id);
            Ok(())
        })
        .await
    }
}
