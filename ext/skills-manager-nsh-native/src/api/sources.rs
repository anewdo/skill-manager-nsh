use std::path::Path;

use nsh_core::prelude::*;

use crate::api::artifacts::StagedSkill;
use crate::api::native::{app_state, js_error, run_task};
use crate::core::model::SkillSource;
use crate::core::operations::OperationEvent;
use crate::core::sources::common::{
    canonical_source, download as download_source, downloaded_source,
};
use crate::core::sources::skills_sh::marketplace_source;

#[derive(Debug, JsObject)]
pub struct MarketplaceSourceInput {
    pub source: String,
    pub skill_id: String,
}

/// Remote Skill downloads owned by the returned `StagedSkill` instances.
#[module]
pub struct SourcesNative;

/// Synchronous canonical `SkillSource` constructors for local imports.
#[module]
pub struct LocalSourceNative;

#[module(flat)]
impl LocalSourceNative {
    /// Builds the canonical folder lineage (and its `source_key`) from a directory path.
    pub fn folder_source(path: String) -> std::result::Result<SkillSource, JsError> {
        let path = Path::new(&path);
        if !path.is_absolute() {
            return Err(js_error(crate::core::error::AppError::invalid_input(
                "local folder source path must be absolute",
            )));
        }
        Ok(SkillSource::folder(path))
    }

    /// Builds the canonical ZIP entry lineage from the archive path and entry root.
    pub fn zip_source(
        path: String,
        relative_root: String,
    ) -> std::result::Result<SkillSource, JsError> {
        let path = Path::new(&path);
        if !path.is_absolute() {
            return Err(js_error(crate::core::error::AppError::invalid_input(
                "local zip source path must be absolute",
            )));
        }
        Ok(SkillSource::zip(path, &relative_root))
    }
}

#[module]
impl SourcesNative {
    /// Builds the sources of one parsed marketplace response in a single bridge call.
    pub fn marketplace_sources(
        entries: Vec<MarketplaceSourceInput>,
    ) -> std::result::Result<Vec<SkillSource>, JsError> {
        entries
            .into_iter()
            .map(|entry| marketplace_source(&entry.source, &entry.skill_id).map_err(js_error))
            .collect()
    }

    /// Validates a stored source and returns its canonical form.
    pub async fn canonicalize(source: SkillSource) -> std::result::Result<SkillSource, JsError> {
        crate::api::native::run_short_blocking(move || canonical_source(source)).await
    }

    /// Downloads a remote Skill source; the instance's lifetime owns the files.
    pub async fn download(
        source: SkillSource,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<StagedSkill, JsError> {
        let state = app_state().map_err(js_error)?;
        run_task(task_id, on_event, move |context| {
            let source = canonical_source(source)?;
            let network = state.store.settings()?.network();
            let downloaded = download_source(&state.repo, &source, &network, &context)?;
            let source = downloaded_source(source, &downloaded)?;
            Ok(StagedSkill::from_downloaded(downloaded, Some(source)))
        })
        .await
    }
}
