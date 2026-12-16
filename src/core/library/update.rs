use std::fs;

use chrono::Utc;
use serde_json::json;
use uuid::Uuid;

use super::common::{
    batch_progress, cleanup_parent_directories, create_parent_directories, ensure_target_missing,
    local_modified_error, progress, skill_not_found,
};
use super::inspect::inspect_local;
use crate::core::central_repo::CentralRepo;
use crate::core::content_identity::content_hash;
use crate::core::deploy::service::{CopySyncFailure, ensure_copies_unmodified, refresh_copies};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{
    BatchItemFailure, CheckUpdatesReport, InstalledSkill, LocalState, OperationProgress,
    SkillSource, SourceType, UpdateCheckItem, UpdateConflictPolicy, UpdateState,
};
use crate::core::network::NetworkSettings;
use crate::core::operations::OperationContext;
use crate::core::sources::common::{
    DownloadObserver, DownloadProgress, DownloadedSkill, canonical_source, download,
};
use crate::core::sources::github::common::GitVerification;
use crate::core::sources::github::updates::{
    GitRepositories, GitUpdateTransport, UpdateSnapshots, skill_root,
};
use crate::core::store::Store;

pub fn check_updates(
    repo: &CentralRepo,
    store: &Store,
    ids: &[String],
    network: &NetworkSettings,
    context: &OperationContext,
) -> Result<CheckUpdatesReport> {
    check_updates_with_transport(
        repo,
        store,
        ids,
        network,
        context,
        &mut GitRepositories {
            staging: &repo.staging_dir(),
            network,
        },
    )
}

pub(crate) fn check_updates_with_transport(
    repo: &CentralRepo,
    store: &Store,
    ids: &[String],
    network: &NetworkSettings,
    context: &OperationContext,
    transport: &mut impl GitUpdateTransport,
) -> Result<CheckUpdatesReport> {
    let mut snapshots = UpdateSnapshots::default();
    check_batch(
        store,
        ids,
        |id, index, total| {
            check_remote(store, id, |skill| {
                let mut progress = batch_progress("checking", index, total, true);
                progress.detail = Some(skill.display_name.clone());
                let observer = CheckObserver { context, progress };
                let source = remote_source(skill)?;
                if source.source_type != SourceType::GitHub {
                    return downloaded_content(skill, download(repo, &source, network, &observer)?);
                }
                let target = snapshots.target(&source, transport, &observer)?;
                let previous = store
                    .git_verification(id)?
                    .filter(|previous| previous.matches(skill, &source, &target.reference));
                if let Some(previous) = previous
                    .as_ref()
                    .filter(|previous| previous.identity.revision == target.revision)
                {
                    return Ok(RemoteContent {
                        hash: previous.content_hash.clone(),
                        revision: Some(target.revision),
                        verification: Some(previous.clone()),
                    });
                }
                let snapshot = snapshots.snapshot(&target, transport, &observer)?;
                let root = skill_root(snapshot, &source, &network.proxy, &observer)?;
                let identity = snapshot.identity(&root, &network.proxy, &observer)?;
                if let Some(previous) = previous.filter(|previous| {
                    previous.identity.root == root && previous.identity.tree == identity.tree
                }) {
                    return Ok(RemoteContent {
                        hash: previous.content_hash.clone(),
                        revision: Some(identity.revision.clone()),
                        verification: Some(GitVerification {
                            identity,
                            ..previous
                        }),
                    });
                }
                downloaded_content(skill, transport.download(snapshot, &root, &observer)?)
            })
        },
        context,
    )
}

#[cfg(test)]
pub(super) fn check_updates_with_download(
    store: &Store,
    ids: &[String],
    mut download: impl FnMut(&str) -> Result<DownloadedSkill>,
    context: &OperationContext,
) -> Result<CheckUpdatesReport> {
    check_batch(
        store,
        ids,
        |id, _, _| check_update_with_download(store, id, || download(id)),
        context,
    )
}

fn check_batch(
    store: &Store,
    ids: &[String],
    mut check: impl FnMut(&str, u64, u64) -> Result<UpdateCheckItem>,
    context: &OperationContext,
) -> Result<CheckUpdatesReport> {
    if ids.is_empty() {
        return Err(AppError::invalid_input("at least one skill id is required"));
    }
    let mut report = CheckUpdatesReport {
        checked: Vec::new(),
        failed: Vec::new(),
        cancelled: false,
    };
    let total = ids.len() as u64;
    let mut changed = false;

    for (index, id) in ids.iter().enumerate() {
        let mut item_progress = batch_progress("checking", index as u64, total, true);
        let before = store.skill(id)?;
        item_progress.detail = before.as_ref().map(|skill| skill.display_name.clone());
        match context.progress(item_progress) {
            Ok(()) => {}
            Err(error) if error.code == ErrorCode::Cancelled => {
                if index == 0 {
                    return Err(error);
                }
                report.cancelled = true;
                break;
            }
            Err(error) => return Err(error),
        }
        let result = check(id, index as u64, total);
        changed |= store.skill(id)? != before;
        match result {
            Ok(item) => report.checked.push(item),
            Err(error) if error.code == ErrorCode::Cancelled => {
                if index == 0 {
                    return Err(error);
                }
                report.cancelled = true;
                break;
            }
            Err(error) => report.failed.push(BatchItemFailure {
                id: id.clone(),
                error,
            }),
        }
    }
    if changed {
        context.library_changed();
    }
    Ok(report)
}

#[cfg(test)]
pub(crate) fn check_update_with_download(
    store: &Store,
    id: &str,
    download: impl FnOnce() -> Result<DownloadedSkill>,
) -> Result<UpdateCheckItem> {
    check_remote(store, id, |skill| downloaded_content(skill, download()?))
}

struct RemoteContent {
    hash: String,
    revision: Option<String>,
    verification: Option<GitVerification>,
}

struct CheckObserver<'a> {
    context: &'a OperationContext,
    progress: OperationProgress,
}

impl DownloadObserver for CheckObserver<'_> {
    fn check_cancelled(&self) -> Result<()> {
        self.context.check_cancelled()
    }

    fn report(&self, transfer: DownloadProgress) -> Result<()> {
        let mut progress = self.progress.clone();
        progress.bytes = transfer.bytes;
        progress.bytes_total = transfer.bytes_total;
        if let Some(detail) = transfer.detail {
            progress.detail = Some(format!(
                "{} · {detail}",
                progress.detail.as_deref().unwrap_or_default()
            ));
        }
        self.context.progress(progress)
    }
}

fn downloaded_content(
    skill: &InstalledSkill,
    downloaded: DownloadedSkill,
) -> Result<RemoteContent> {
    let hash = content_hash(&downloaded.skill_root)?;
    let verification = GitVerification::from_download(skill, &downloaded, &hash);
    Ok(RemoteContent {
        hash,
        revision: downloaded
            .revision
            .clone()
            .or_else(|| downloaded.digest.clone()),
        verification,
    })
}

fn check_remote(
    store: &Store,
    id: &str,
    remote: impl FnOnce(&InstalledSkill) -> Result<RemoteContent>,
) -> Result<UpdateCheckItem> {
    let skill = store.skill(id)?.ok_or_else(skill_not_found)?;
    let checked_at = Utc::now().timestamp_millis();

    match remote(&skill) {
        Ok(RemoteContent {
            hash,
            revision: remote_revision,
            verification,
        }) => {
            let update_state = if skill.baseline_hash.as_deref() == Some(hash.as_str()) {
                UpdateState::UpToDate
            } else {
                UpdateState::Available
            };
            store.update_update_check(
                id,
                remote_revision.as_deref(),
                update_state,
                checked_at,
                None,
                verification.as_ref(),
            )?;
            Ok(UpdateCheckItem {
                id: skill.id,
                display_name: skill.display_name,
                update_state,
                remote_revision,
            })
        }
        Err(error) => {
            if error.code == ErrorCode::Cancelled {
                return Err(error);
            }
            store.update_update_check(
                id,
                skill.remote_revision.as_deref(),
                UpdateState::CheckFailed,
                checked_at,
                Some(&error.message),
                None,
            )?;
            Err(error)
        }
    }
}

pub fn apply_update(
    repo: &CentralRepo,
    store: &Store,
    id: &str,
    policy: UpdateConflictPolicy,
    network: &NetworkSettings,
    context: &OperationContext,
) -> Result<InstalledSkill> {
    let skill = store.skill(id)?.ok_or_else(skill_not_found)?;
    let source = remote_source(&skill)?;
    apply_update_with_download(
        repo,
        store,
        id,
        policy,
        || download(repo, &source, network, context),
        context,
    )
}

pub(crate) fn apply_update_with_download(
    repo: &CentralRepo,
    store: &Store,
    id: &str,
    policy: UpdateConflictPolicy,
    download: impl FnOnce() -> Result<DownloadedSkill>,
    context: &OperationContext,
) -> Result<InstalledSkill> {
    let skill = store.skill(id)?.ok_or_else(skill_not_found)?;
    // A deployed copy is refreshed after the swap; one someone changed refuses
    // the update before anything is touched.
    ensure_copies_unmodified(store, id)?;
    let initial = inspect_local(repo, &skill)?;
    if initial.state == LocalState::Modified && policy == UpdateConflictPolicy::Reject {
        store.update_local_state(
            id,
            initial
                .summary
                .as_ref()
                .map(|summary| summary.hash.as_str()),
            LocalState::Modified,
            Utc::now().timestamp_millis(),
        )?;
        return Err(local_modified_error(
            &skill,
            "local changes must be confirmed before updating this skill",
        ));
    }

    context.progress(progress("downloading", true))?;
    let downloaded = download()?;
    context.progress(progress("validating", true))?;
    let hash = content_hash(&downloaded.skill_root)?;
    let remote_revision = downloaded
        .revision
        .clone()
        .or_else(|| downloaded.digest.clone());

    context.progress(progress("installing", false))?;
    // Only the download ran on the transfer lane; the file swap and the
    // library record commit on the local lane, in order with every other write.
    let job_repo = repo.clone();
    let job_store = store.clone();
    let job_id = id.to_owned();
    let job_skill = skill.clone();
    let job_policy = policy;
    context.run_local(move |lane| {
        let current = job_store.skill(&job_id)?.ok_or_else(skill_not_found)?;
        if current.root_relpath != job_skill.root_relpath {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "skill was renamed by another operation",
            ));
        }
        let local = inspect_local(&job_repo, &current)?;
        if local.state == LocalState::Modified && job_policy == UpdateConflictPolicy::Reject {
            job_store.update_local_state(
                &job_id,
                local.summary.as_ref().map(|summary| summary.hash.as_str()),
                LocalState::Modified,
                Utc::now().timestamp_millis(),
            )?;
            return Err(local_modified_error(
                &current,
                "local changes must be confirmed before updating this skill",
            ));
        }

        let now = Utc::now().timestamp_millis();
        let mut verification = GitVerification::from_download(&current, &downloaded, &hash);
        if let Some(verification) = &mut verification {
            verification.baseline_hash = Some(hash.clone());
        }
        let unchanged = local.state == LocalState::Clean
            && current.baseline_hash.as_deref() == Some(hash.as_str());
        if unchanged {
            job_store.update_skill_after_update(
                &job_id,
                remote_revision.as_deref(),
                remote_revision.as_deref(),
                &hash,
                now,
                verification.as_ref(),
            )?;
            return finish_update(&job_store, &job_repo, &current, &lane);
        }

        // The copy may have been edited while the download ran.
        ensure_copies_unmodified(&job_store, &job_id)?;

        let target = job_repo.skill_path(&current.root_relpath)?;
        let created_parents = if local.summary.is_some() {
            Vec::new()
        } else {
            create_parent_directories(&target)?
        };

        let backup = if local.summary.is_some() {
            let backup_relpath = format!("update-{}", Uuid::new_v4());
            let backup_path = job_repo.staging_path(&backup_relpath)?;
            ensure_target_missing(&backup_path, &backup_relpath)?;
            if let Err(error) = fs::rename(&target, &backup_path) {
                cleanup_parent_directories(&created_parents);
                return Err(error.into());
            }
            Some(backup_path)
        } else {
            None
        };

        if let Err(error) = fs::rename(&downloaded.skill_root, &target) {
            let restored = match &backup {
                Some(backup_path) => fs::rename(backup_path, &target).map_err(|rollback| {
                    AppError::internal(format!(
                        "placing updated files failed ({error}); restoring the original directory also failed ({rollback}); original files remain at {}",
                        backup_path.display()
                    ))
                }),
                None => Ok(()),
            };
            cleanup_parent_directories(&created_parents);
            restored?;
            return Err(error.into());
        }

        if let Err(error) = job_store.update_skill_after_update(
            &job_id,
            remote_revision.as_deref(),
            remote_revision.as_deref(),
            &hash,
            now,
            verification.as_ref(),
        ) {
            let moved_new = fs::rename(&target, &downloaded.skill_root);
            let restored = match &backup {
                Some(backup_path) => fs::rename(backup_path, &target),
                None => Ok(()),
            };
            if moved_new.is_err() || restored.is_err() {
                return Err(AppError::internal(format!(
                    "database update failed ({error}); restoring the previous skill failed; files remain at {}",
                    target.display()
                )));
            }
            cleanup_parent_directories(&created_parents);
            return Err(error);
        }

        if let Some(backup_path) = backup {
            let _ = fs::remove_dir_all(&backup_path);
        }
        finish_update(&job_store, &job_repo, &current, &lane)
    })
}

fn finish_update(
    store: &Store,
    repo: &CentralRepo,
    skill: &InstalledSkill,
    context: &OperationContext,
) -> Result<InstalledSkill> {
    context.library_changed();
    let failures = refresh_copies(store, repo, skill, context)?;
    let updated = store
        .skill(&skill.id)?
        .ok_or_else(|| AppError::internal("skill disappeared after update"))?;
    if failures.is_empty() {
        Ok(updated)
    } else {
        Err(copy_sync_error(&failures))
    }
}

/// The library and its links are current; these copies are not.
pub(super) fn copy_sync_error(failures: &[CopySyncFailure]) -> AppError {
    let paths: Vec<&str> = failures
        .iter()
        .map(|failure| failure.path.as_str())
        .collect();
    let details: Vec<serde_json::Value> = failures
        .iter()
        .map(|failure| json!({ "path": &failure.path, "message": &failure.message }))
        .collect();
    AppError::internal(format!(
        "the Skill was updated, but {} deployed copies could not be refreshed; retract and add them again",
        failures.len()
    ))
    .with_details(json!({
        "reason": "copy_sync_failed",
        "paths": paths,
        "failures": details,
    }))
}

fn remote_source(skill: &InstalledSkill) -> Result<SkillSource> {
    let source = skill
        .source
        .clone()
        .ok_or_else(|| AppError::new(ErrorCode::Unsupported, "skill has no remote source"))?;
    canonical_source(source)
}
