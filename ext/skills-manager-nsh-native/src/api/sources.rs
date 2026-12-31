use std::path::Path;

use nsh_core::prelude::*;

use crate::api::artifacts::StagedSkill;
use crate::api::native::{app_state, js_error, run_task};
use crate::core::error::AppError;
use crate::core::metadata::SkillMetadata;
use crate::core::model::{SkillSource, SourceType};
use crate::core::operations::OperationEvent;
use crate::core::sources::common::{
    canonical_source, download as download_source, downloaded_source, resolved_source,
};
use crate::core::sources::github::repository;
use crate::core::sources::skills_sh::marketplace_source;

#[derive(Debug, JsObject)]
pub struct MarketplaceSourceInput {
    pub source: String,
    pub skill_id: String,
}

#[derive(Debug, JsObject)]
pub struct GithubPreview {
    pub source: SkillSource,
    pub metadata: SkillMetadata,
    pub relative_root: String,
    pub revision: String,
    pub skill_md: String,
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
    /// Reads SKILL.md and metadata for a GitHub source.
    pub async fn preview(
        source: SkillSource,
        task_id: String,
        on_event: Callback<OperationEvent>,
    ) -> std::result::Result<GithubPreview, JsError> {
        let state = app_state().map_err(js_error)?;
        run_task(task_id, on_event, move |context| {
            let source = canonical_source(source)?;
            let network = state.store.settings()?.network();
            if source.source_type != SourceType::GitHub {
                return Err(AppError::invalid_input("GitHub preview source is required"));
            }
            let document =
                repository::preview(&source, &network, &state.repo.staging_dir(), &context)?;
            context.check_cancelled()?;
            let source = resolved_source(source, &document.relative_root)?;
            Ok(GithubPreview {
                source,
                metadata: document.metadata,
                relative_root: document.relative_root,
                revision: document.revision,
                skill_md: document.skill_md,
            })
        })
        .await
    }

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
