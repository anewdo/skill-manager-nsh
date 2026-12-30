use nsh_core::prelude::*;

use crate::api::artifacts::StagedSkill;
use crate::api::native::{app_state, js_error, run_blocking, run_blocking_with_progress};
use crate::core::model::SkillSource;
use crate::core::operations::OperationEvent;
use crate::core::sources::common::{canonical_source, download as download_source};

/// Remote Skill downloads owned by the returned `StagedSkill` instances.
#[module]
pub struct SourcesNative;

#[module]
impl SourcesNative {
    /// Validates a stored source and returns its canonical form.
    pub async fn canonicalize(source: SkillSource) -> std::result::Result<SkillSource, JsError> {
        run_blocking(move || canonical_source(source)).await
    }

    /// Downloads a remote Skill source; the instance's lifetime owns the files.
    pub async fn download(
        source: SkillSource,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<StagedSkill, JsError> {
        let state = app_state().map_err(js_error)?;
        run_blocking_with_progress(task_id, on_event, move |context| {
            let source = canonical_source(source)?;
            let network = state.store.settings()?.network();
            let downloaded = download_source(&state.repo, &source, &network, &context)?;
            Ok(StagedSkill::from_downloaded(downloaded, Some(source)))
        })
        .await
    }
}
