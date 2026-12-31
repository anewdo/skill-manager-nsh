use std::fs;
use std::io;
use std::path::Path;

use nsh_core::prelude::JsObject;
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use super::baseline;
use super::common::{BACKUP_PREFIX, STAGING_PREFIX};
use super::copy;
use super::service::{PendingSpec, insert_tracked_pending, keep_site, new_pending};
use crate::core::agents::paths;
use crate::core::central_repo::CentralRepo;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{DeployMode, DeploymentRecord, InstalledSkill, PendingOperation};
use crate::core::operations::OperationContext;
use crate::core::store::Store;

/// A deployed copy the app could not bring up to date.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsObject)]
pub struct CopySyncFailure {
    pub path: String,
    pub message: String,
}

/// Refuses an update that would overwrite a deployed copy someone changed.
///
/// Links need no check: they follow the library by themselves.
pub fn ensure_copies_unmodified(store: &Store, skill_id: &str) -> Result<()> {
    for record in store.deployment_records_for_skill(skill_id)? {
        if record.mode != DeployMode::Copy {
            continue;
        }
        let final_path = Path::new(&record.target_root).join(&record.dir_name);
        match fs::symlink_metadata(&final_path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            _ => {}
        }
        let Some(expected) = record.deployed_hash.as_deref() else {
            return Err(copy_conflict(
                skill_id,
                &final_path,
                "the copy has no baseline to check it against",
            ));
        };
        match baseline::matches(&final_path, expected) {
            Ok(true) => {}
            Ok(false) => {
                return Err(copy_conflict(
                    skill_id,
                    &final_path,
                    "the deployed copy was changed; it is kept",
                ));
            }
            Err(error) => {
                return Err(copy_conflict(
                    skill_id,
                    &final_path,
                    &format!("the deployed copy could not be checked: {error}"),
                ));
            }
        }
    }
    Ok(())
}

/// Refreshes copies authorized by `ensure_copies_unmodified` under the same write lock.
/// Reports failures per target so the remaining copies can still be updated.
pub fn refresh_copies(
    store: &Store,
    repo: &CentralRepo,
    skill: &InstalledSkill,
    context: &OperationContext,
) -> Result<Vec<CopySyncFailure>> {
    let records: Vec<_> = store
        .deployment_records_for_skill(&skill.id)?
        .into_iter()
        .filter(|record| record.mode == DeployMode::Copy)
        .collect();
    if records.is_empty() {
        return Ok(Vec::new());
    }
    let source = repo.skill_path(&skill.root_relpath)?;
    let source_version = baseline::full(&source)?;
    let mut failures = Vec::new();
    let mut changed = false;
    for record in records {
        match refresh_copy(store, &source, &source_version, &record) {
            Ok(true) => changed = true,
            Ok(false) => {}
            Err(failure) => failures.push(failure),
        }
    }
    if changed {
        context.deployment_changed();
    }
    Ok(failures)
}

/// Returns whether the copy was replaced; `false` when it was already current.
fn refresh_copy(
    store: &Store,
    source: &Path,
    source_version: &str,
    record: &DeploymentRecord,
) -> std::result::Result<bool, CopySyncFailure> {
    let final_path = Path::new(&record.target_root).join(&record.dir_name);
    match fs::symlink_metadata(&final_path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Ok(metadata) if metadata.is_dir() && !crate::core::agents::common::is_link(&metadata) => {}
        Ok(_) => {
            return Err(sync_failure(
                &final_path,
                "the deployment path is not a real directory".to_owned(),
            ));
        }
        Err(error) => {
            return Err(sync_failure(
                &final_path,
                format!("reading it failed: {error}"),
            ));
        }
    }
    // 保护摘要允许同大小资源变更；同步必须比较上次成功发布的完整版本。
    // 发布失败不更新版本，下一次刷新仍会重试。
    if record.deployed_version_hash.as_deref() == Some(source_version) {
        return Ok(false);
    }
    let staging = tempfile::Builder::new()
        .prefix(STAGING_PREFIX)
        .tempdir_in(final_path.parent().ok_or_else(|| {
            sync_failure(&final_path, "the deployment path has no parent".to_owned())
        })?)
        .map_err(|error| sync_failure(&final_path, format!("staging failed: {error}")))?;
    let staging_root = staging.path().join("skill");
    copy::stage(source, &staging_root)
        .map_err(|error| sync_failure(&final_path, format!("staging failed: {error}")))?;
    let (hash, version_hash) = baseline::compute_both(&staging_root).map_err(|error| {
        sync_failure(
            &final_path,
            format!("hashing the new files failed: {error}"),
        )
    })?;

    let backup_path = final_path
        .parent()
        .ok_or_else(|| sync_failure(&final_path, "the deployment path has no parent".to_owned()))?
        .join(format!("{BACKUP_PREFIX}{}", Uuid::new_v4()));
    let agent_key = store
        .target_agents(&record.target_id)
        .map_err(|error| sync_failure(&final_path, format!("reading its Agents failed: {error}")))?
        .into_iter()
        .next()
        .unwrap_or_default();
    let pending = new_pending(PendingSpec {
        operation: PendingOperation::Add,
        agent_key: &agent_key,
        target_id: &record.target_id,
        skill_id: &record.skill_id,
        dir_name: &record.dir_name,
        mode: DeployMode::Copy,
        final_path: &final_path,
        backup_path: Some(&backup_path),
    });
    let _live = insert_tracked_pending(store, &pending).map_err(|error| {
        sync_failure(&final_path, format!("writing the marker failed: {error}"))
    })?;

    if let Err(error) = copy::move_to_backup(&final_path, &backup_path) {
        let _ = store.delete_pending(&pending.id);
        return Err(sync_failure(
            &final_path,
            format!("moving the old copy aside failed: {error}"),
        ));
    }
    if let Err(error) = copy::publish(&staging_root, &final_path) {
        if copy::restore_backup(&backup_path, &final_path).is_ok() {
            let _ = store.delete_pending(&pending.id);
            return Err(sync_failure(
                &final_path,
                format!("placing the new copy failed: {error}; the old copy was restored"),
            ));
        }
        let error = keep_site(
            store,
            &pending,
            &format!("placing the new copy failed ({error}); restoring the old copy also failed"),
            vec![backup_path.clone(), final_path.clone()],
        );
        return Err(sync_failure(&backup_path, error.message));
    }

    let updated = DeploymentRecord {
        deployed_hash: Some(hash),
        deployed_version_hash: Some(version_hash),
        ..record.clone()
    };
    if let Err(error) = store.commit_deployment_add(&updated, &pending.id) {
        if let Err(rollback) = copy::remove_tree(&final_path)
            .and_then(|()| copy::restore_backup(&backup_path, &final_path))
        {
            let error = keep_site(
                store,
                &pending,
                &format!(
                    "recording the new copy failed ({error}); rolling back the new copy also failed ({rollback})"
                ),
                vec![backup_path.clone(), final_path.clone()],
            );
            return Err(sync_failure(&backup_path, error.message));
        }
        let _ = store.delete_pending(&pending.id);
        return Err(sync_failure(
            &final_path,
            format!("recording the new copy failed: {error}"),
        ));
    }

    if let Err(error) = copy::remove_tree(&backup_path) {
        return Err(sync_failure(
            &backup_path,
            format!("the copy was updated, but removing the backup failed: {error}"),
        ));
    }
    Ok(true)
}

fn sync_failure(path: &Path, message: String) -> CopySyncFailure {
    CopySyncFailure {
        path: paths::display(path),
        message,
    }
}

fn copy_conflict(skill_id: &str, path: &Path, message: &str) -> AppError {
    AppError::new(ErrorCode::Conflict, message.to_owned()).with_details(json!({
        "reason": "copy_modified",
        "skill": skill_id,
        "path": paths::display(path),
    }))
}
