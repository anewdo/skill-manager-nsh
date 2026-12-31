use std::fs;
use std::path::Path;

use chrono::Utc;
use uuid::Uuid;

use super::common::{
    backup_original_files, deployed_error, ensure_target_missing, last_component,
    local_modified_error, progress, restore_original_files, skill_not_found,
};
use super::inspect::inspect_local;
use crate::core::central_repo::CentralRepo;
use crate::core::deploy::service::retract_skill;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{DeletedItem, InstalledSkill, LocalState};
use crate::core::naming::{RenameKind, classify_rename, root_key};
use crate::core::operations::OperationContext;
use crate::core::store::Store;

pub fn rename_skill(
    repo: &CentralRepo,
    store: &Store,
    id: &str,
    new_name: &str,
    context: &OperationContext,
) -> Result<InstalledSkill> {
    context.progress(progress("renaming", true))?;
    let skill = store.skill(id)?.ok_or_else(skill_not_found)?;
    if store.skill_is_deployed(id)? {
        return Err(deployed_error(&skill.id, &skill.display_name));
    }
    let kind = classify_rename(last_component(&skill.root_relpath), new_name)?;
    if kind == RenameKind::Same {
        return Ok(skill);
    }

    let new_relpath = replace_last_component(&skill.root_relpath, new_name);
    let new_root_key = root_key(&new_relpath);
    reject_root_key_conflict(store, &skill, &new_root_key, &new_relpath)?;

    let source = repo.skill_path(&skill.root_relpath)?;
    let target = repo.skill_path(&new_relpath)?;
    ensure_directory(&source, &skill.root_relpath)?;
    if !(cfg!(windows) && kind == RenameKind::CaseOnly) {
        ensure_target_missing(&target, &new_relpath)?;
    }

    let current = store.skill(id)?.ok_or_else(skill_not_found)?;
    if current.root_relpath != skill.root_relpath {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "skill was renamed by another operation",
        ));
    }
    context.check_cancelled()?;

    move_path(&source, &target, kind == RenameKind::CaseOnly)?;
    if let Err(error) = store.update_skill_rename(
        id,
        new_name,
        &new_relpath,
        &new_root_key,
        Utc::now().timestamp_millis(),
    ) {
        if let Err(rollback) = move_path(&target, &source, kind == RenameKind::CaseOnly) {
            return Err(AppError::internal(format!(
                "database update failed ({error}); restoring the original directory also failed ({rollback}); files remain at {}",
                target.display()
            )));
        }
        return Err(error);
    }

    context.library_changed();
    store
        .skill(id)?
        .ok_or_else(|| AppError::internal("skill disappeared after rename"))
}

/// Deletes one Skill, retracting its deployments and removing its files and record.
pub fn delete_skill(
    repo: &CentralRepo,
    store: &Store,
    id: &str,
    confirm_modified: bool,
    context: &OperationContext,
) -> Result<DeletedItem> {
    context.check_cancelled()?;
    let skill = store.skill(id)?.ok_or_else(skill_not_found)?;
    let inspection = inspect_local(repo, &skill)?;

    if inspection.state == LocalState::Modified && !confirm_modified {
        store.update_local_state(
            id,
            inspection
                .summary
                .as_ref()
                .map(|summary| summary.hash.as_str()),
            LocalState::Modified,
            Utc::now().timestamp_millis(),
        )?;
        return Err(local_modified_error(
            &skill,
            "local changes must be confirmed before deleting this skill",
        ));
    }

    // Deployments are retracted before the library directory goes away: a link
    // points into it, and a copy's record would lose its Skill.
    retract_skill(store, repo, &skill, context)?;

    let mut item = DeletedItem {
        id: skill.id.clone(),
        display_name: skill.display_name.clone(),
        cleanup_warning: None,
    };
    if inspection.summary.is_none() {
        store.delete_skill_record(id)?;
        context.library_changed();
        return Ok(item);
    }

    let name = format!("delete-{}", Uuid::new_v4());
    let backup = backup_original_files(repo, &inspection.path, &name)?;

    if let Err(error) = store.delete_skill_record(id) {
        restore_original_files(&backup, &inspection.path, &error)?;
        return Err(error);
    }
    context.library_changed();

    match repo.staging_path(&name).and_then(|staging_path| {
        ensure_target_missing(&staging_path, &name)?;
        fs::rename(&backup, &staging_path)?;
        Ok(staging_path)
    }) {
        Ok(staging_path) => cleanup_deleted_skill_dir(&staging_path, &mut item),
        Err(error) => {
            item.cleanup_warning = Some(format!(
                "skill was removed from the library, but leftover files at {} could not be staged for cleanup: {error}",
                backup.display()
            ));
        }
    }
    Ok(item)
}

pub(super) fn cleanup_deleted_skill_dir(staging_path: &Path, item: &mut DeletedItem) {
    if let Err(error) = fs::remove_dir_all(staging_path) {
        item.cleanup_warning = Some(format!(
            "skill was removed from the library, but leftover files at {} could not be deleted: {error}",
            staging_path.display()
        ));
    }
}

fn reject_root_key_conflict(
    store: &Store,
    skill: &InstalledSkill,
    new_root_key: &str,
    new_relpath: &str,
) -> Result<()> {
    let conflict = store
        .list_skills()?
        .into_iter()
        .any(|other| other.id != skill.id && other.root_key == new_root_key);
    if conflict {
        return Err(AppError::new(
            ErrorCode::Conflict,
            format!("skill target already exists: {new_relpath}"),
        ));
    }
    Ok(())
}

fn ensure_directory(path: &Path, relative: &str) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_dir() => Ok(()),
        Ok(_) => Err(AppError::new(
            ErrorCode::Conflict,
            format!("skill path is not a directory: {relative}"),
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(AppError::new(
            ErrorCode::NotFound,
            format!("skill files are missing: {relative}"),
        )),
        Err(error) => Err(error.into()),
    }
}

fn move_path(from: &Path, to: &Path, case_only: bool) -> Result<()> {
    if !case_only {
        return fs::rename(from, to).map_err(Into::into);
    }
    let parent = to
        .parent()
        .ok_or_else(|| AppError::unsafe_path("rename target has no parent"))?;
    let intermediate = parent.join(format!(".skills-manager-rename-{}", Uuid::new_v4()));
    fs::rename(from, &intermediate)?;
    match fs::rename(&intermediate, to) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = fs::rename(&intermediate, from);
            Err(error.into())
        }
    }
}

fn replace_last_component(relative: &str, new_name: &str) -> String {
    match relative.rsplit_once('/') {
        Some((parent, _)) => format!("{parent}/{new_name}"),
        None => new_name.to_owned(),
    }
}
