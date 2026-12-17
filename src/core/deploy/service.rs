use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use super::authorize::{self, EntryState};
use super::baseline;
use super::common::{
    BACKUP_PREFIX, CandidateState, DeploymentAgent, DeploymentCandidate, DeploymentDrawer,
    DeploymentOutcome, PendingInspection, STAGING_PREFIX, SkillDeploymentSummary, library_dir_name,
};
use super::copy;
use super::link;
use crate::core::agents::{paths, registry, service as agent_service};
use crate::core::central_repo::CentralRepo;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{
    DeployMode, DeployTargetRecord, DeploymentRecord, InstalledSkill, PendingDeployment,
    PendingOperation,
};
use crate::core::operations::OperationContext;
use crate::core::store::Store;

/// The library as the deployment drawer shows it, with what the target holds.
pub fn drawer(
    store: &Store,
    repo: &CentralRepo,
    home: &Path,
    agent_key: &str,
) -> Result<DeploymentDrawer> {
    let agent = agent_service::resolve(store, agent_key, home)?;
    let root = &agent.skills_path;
    let inspection = inspect_pending(store, repo, agent_key)?;
    let target = target_for_root(store, root)?;
    let records: HashMap<String, DeploymentRecord> = match &target {
        Some(target) => store
            .deployment_records_for_target(&target.id)?
            .into_iter()
            .map(|record| (record.skill_id.clone(), record))
            .collect(),
        None => HashMap::new(),
    };
    let occupied: HashMap<String, String> = records
        .values()
        .map(|record| (record.dir_key.clone(), record.skill_id.clone()))
        .collect();

    let mut skills = store.list_skills()?;
    skills.sort_by(|left, right| {
        paths::name_key(&left.display_name)
            .cmp(&paths::name_key(&right.display_name))
            .then_with(|| left.display_name.cmp(&right.display_name))
    });

    let mut candidates = Vec::with_capacity(skills.len());
    for skill in &skills {
        candidates.push(candidate_for(
            repo,
            root,
            skill,
            records.get(&skill.id),
            &occupied,
        ));
    }

    Ok(DeploymentDrawer {
        agent_key: agent.key,
        root_path: paths::display(root),
        paused: inspection.paused,
        notes: inspection.notes,
        candidates,
    })
}

/// What one deployment write asks for: which Skill, on or off, and optionally
/// the mode for this Skill instead of the saved default.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeploymentRequest<'a> {
    pub agent_key: &'a str,
    pub skill_id: &'a str,
    pub enabled: bool,
    pub mode: Option<DeployMode>,
}

/// Deploys or retracts one Skill for one Agent.
///
/// Switching the mode of a deployed Skill replaces its deployment. The caller
/// runs it on the local lane. Everything is read again here: the drawer's
/// snapshot never authorizes a write.
pub fn set(
    store: &Store,
    repo: &CentralRepo,
    home: &Path,
    request: DeploymentRequest<'_>,
    context: &OperationContext,
) -> Result<DeploymentOutcome> {
    let inspection = inspect_pending(store, repo, request.agent_key)?;
    if inspection.paused {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "this agent is paused until its unfinished deployment is checked",
        )
        .with_details(json!({
            "reason": "deployment_paused",
            "agent": request.agent_key,
            "notes": inspection.notes,
        })));
    }

    let agent = agent_service::resolve(store, request.agent_key, home)?;
    let root = agent.skills_path;
    let skill = store
        .skill(request.skill_id)?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "skill was not found"))?;

    if request.enabled {
        let mode = request.mode.unwrap_or(store.settings()?.deploy_mode);
        add(store, repo, request.agent_key, &root, &skill, mode, context)
    } else {
        remove(store, repo, request.agent_key, &root, &skill, context)
    }
}

fn add(
    store: &Store,
    repo: &CentralRepo,
    agent_key: &str,
    root: &Path,
    skill: &InstalledSkill,
    mode: DeployMode,
    context: &OperationContext,
) -> Result<DeploymentOutcome> {
    let source = repo.skill_path(&skill.root_relpath)?;
    validate_source(&source)?;

    let dir_name = library_dir_name(&skill.root_relpath).to_owned();
    if dir_name.is_empty() {
        return Err(AppError::new(
            ErrorCode::NotFound,
            "the skill directory name is empty",
        ));
    }

    // Check everything before writing, including the Target row itself.
    let existing = match target_for_root(store, root)? {
        Some(target) => store.deployment_record(&target.id, &skill.id)?,
        None => None,
    };
    let new_deployment = NewDeployment {
        store,
        agent_key,
        root,
        skill_id: &skill.id,
        source: &source,
        dir_name: &dir_name,
        context,
    };
    if let Some(record) = existing {
        if record.mode == mode {
            return Ok(DeploymentOutcome {
                agent_key: agent_key.to_owned(),
                skill_id: skill.id.clone(),
                enabled: true,
                mode: Some(record.mode),
                changed: false,
                warning: None,
                warning_path: None,
            });
        }
        ensure_removable(&record, agent_key, Some(&source))?;
        remove_record(store, agent_key, &record, Some(&source), context)?;
        return match deploy_new(&new_deployment, mode) {
            Ok(outcome) => Ok(outcome),
            Err(error) => {
                // A failed switch leaves the Skill deployed the way it was.
                let _ = deploy_new(&new_deployment, record.mode);
                Err(error)
            }
        };
    }

    deploy_new(&new_deployment, mode)
}

struct NewDeployment<'a> {
    store: &'a Store,
    agent_key: &'a str,
    root: &'a Path,
    skill_id: &'a str,
    source: &'a Path,
    dir_name: &'a str,
    context: &'a OperationContext,
}

fn deploy_new(spec: &NewDeployment<'_>, mode: DeployMode) -> Result<DeploymentOutcome> {
    let dir_key = paths::name_key(spec.dir_name);
    let final_path = spec.root.join(spec.dir_name);

    if let Some(target) = target_for_root(spec.store, spec.root)?
        && let Some(other) = spec
            .store
            .deployment_records_for_target(&target.id)?
            .into_iter()
            .find(|record| record.dir_key == dir_key)
    {
        return Err(refusal(
            "name_taken",
            Some(&final_path),
            spec.agent_key,
            spec.skill_id,
            mode,
            None,
            format!(
                "another skill already uses the name {} for this agent: {}",
                spec.dir_name, other.skill_id
            ),
        ));
    }

    match authorize::classify(&final_path, Some(spec.source)) {
        EntryState::Missing => {}
        state => {
            let (reason, detail) = authorize::blocked_reason(&state);
            return Err(refusal(
                reason,
                Some(&final_path),
                spec.agent_key,
                spec.skill_id,
                mode,
                None,
                match detail {
                    Some(detail) => {
                        format!("the name {} is taken: {detail}", spec.dir_name)
                    }
                    None => {
                        format!("the name {} is already taken in this agent", spec.dir_name)
                    }
                },
            ));
        }
    }

    ensure_root(spec.root)?;
    let target = spec.store.ensure_global_target(spec.agent_key, spec.root)?;
    let request = AddRequest {
        store: spec.store,
        agent_key: spec.agent_key,
        skill_id: spec.skill_id,
        source: spec.source,
        root: spec.root,
        final_path: &final_path,
        dir_name: spec.dir_name,
        target: &target,
        context: spec.context,
    };
    match mode {
        DeployMode::Link => add_link(&request),
        DeployMode::Copy => add_copy(&request),
    }
}

struct AddRequest<'a> {
    store: &'a Store,
    agent_key: &'a str,
    skill_id: &'a str,
    source: &'a Path,
    root: &'a Path,
    final_path: &'a Path,
    dir_name: &'a str,
    target: &'a DeployTargetRecord,
    context: &'a OperationContext,
}

fn add_link(request: &AddRequest<'_>) -> Result<DeploymentOutcome> {
    let store = request.store;
    let agent_key = request.agent_key;
    let skill_id = request.skill_id;
    let source = request.source;
    let final_path = request.final_path;
    let dir_name = request.dir_name;
    let target = request.target;
    let context = request.context;
    let pending = new_pending(PendingSpec {
        operation: PendingOperation::Add,
        agent_key,
        target_id: &target.id,
        skill_id,
        dir_name,
        mode: DeployMode::Link,
        final_path,
        staging_path: None,
        backup_path: None,
    });
    store.insert_pending(&pending)?;

    if let Err(error) = link::create(source, final_path) {
        let _ = store.delete_pending(&pending.id);
        return Err(link_failure(
            agent_key,
            skill_id,
            final_path,
            &error.to_string(),
        ));
    }

    let record = DeploymentRecord {
        target_id: target.id.clone(),
        target_root: target.root_path.clone(),
        skill_id: skill_id.to_owned(),
        dir_name: dir_name.to_owned(),
        dir_key: paths::name_key(dir_name),
        mode: DeployMode::Link,
        deployed_hash: None,
    };
    if let Err(error) = store.commit_deployment_add(&record, &pending.id) {
        return Err(rollback_add_link(
            store, &pending, final_path, source, error,
        ));
    }

    context.deployment_changed();
    Ok(DeploymentOutcome {
        agent_key: agent_key.to_owned(),
        skill_id: skill_id.to_owned(),
        enabled: true,
        mode: Some(DeployMode::Link),
        changed: true,
        warning: None,
        warning_path: None,
    })
}

fn add_copy(request: &AddRequest<'_>) -> Result<DeploymentOutcome> {
    let store = request.store;
    let agent_key = request.agent_key;
    let skill_id = request.skill_id;
    let source = request.source;
    let root = request.root;
    let final_path = request.final_path;
    let dir_name = request.dir_name;
    let target = request.target;
    let context = request.context;
    let staging = tempfile::Builder::new()
        .prefix(STAGING_PREFIX)
        .tempdir_in(root)?;
    let staging_root = staging.path().join("skill");
    copy::stage(source, &staging_root)?;
    let hash = baseline::compute(&staging_root)?;

    let pending = new_pending(PendingSpec {
        operation: PendingOperation::Add,
        agent_key,
        target_id: &target.id,
        skill_id,
        dir_name,
        mode: DeployMode::Copy,
        final_path,
        staging_path: Some(&staging_root),
        backup_path: None,
    });
    store.insert_pending(&pending)?;

    if let Err(error) = copy::publish(&staging_root, final_path) {
        let _ = store.delete_pending(&pending.id);
        return Err(refusal(
            "publish_failed",
            Some(final_path),
            agent_key,
            skill_id,
            DeployMode::Copy,
            Some(DeployMode::Copy),
            format!("the copy could not be placed: {error}"),
        ));
    }

    let record = DeploymentRecord {
        target_id: target.id.clone(),
        target_root: target.root_path.clone(),
        skill_id: skill_id.to_owned(),
        dir_name: dir_name.to_owned(),
        dir_key: paths::name_key(dir_name),
        mode: DeployMode::Copy,
        deployed_hash: Some(hash),
    };
    if let Err(error) = store.commit_deployment_add(&record, &pending.id) {
        if let Err(rollback) = copy::remove_tree(final_path) {
            return Err(keep_site(
                store,
                &pending,
                &format!(
                    "database commit failed ({error}); removing the new copy also failed ({rollback}); files remain at {}",
                    final_path.display()
                ),
                vec![final_path.to_path_buf()],
            ));
        }
        let _ = store.delete_pending(&pending.id);
        return Err(error);
    }

    context.deployment_changed();
    Ok(DeploymentOutcome {
        agent_key: agent_key.to_owned(),
        skill_id: skill_id.to_owned(),
        enabled: true,
        mode: Some(DeployMode::Copy),
        changed: true,
        warning: None,
        warning_path: None,
    })
}

fn remove(
    store: &Store,
    repo: &CentralRepo,
    agent_key: &str,
    root: &Path,
    skill: &InstalledSkill,
    context: &OperationContext,
) -> Result<DeploymentOutcome> {
    let target = match target_for_root(store, root)? {
        Some(target) => target,
        None => {
            return Ok(unchanged(agent_key, &skill.id, None));
        }
    };
    let record = match store.deployment_record(&target.id, &skill.id)? {
        Some(record) => record,
        None => return Ok(unchanged(agent_key, &skill.id, None)),
    };

    let source = repo.skill_path(&skill.root_relpath).ok();
    remove_record(store, agent_key, &record, source.as_deref(), context)
}

/// Retracts every deployment of a Skill before the library removes it.
///
/// Every site is checked before any of them is touched: a copy someone changed
/// or content the app does not own refuses the delete as a whole.
pub fn retract_skill(
    store: &Store,
    repo: &CentralRepo,
    skill: &InstalledSkill,
    context: &OperationContext,
) -> Result<()> {
    let records = store.deployment_records_for_skill(&skill.id)?;
    if records.is_empty() {
        return Ok(());
    }
    let source = repo.skill_path(&skill.root_relpath).ok();
    let mut entries = Vec::with_capacity(records.len());
    for record in records {
        let agent_key = store
            .target_agents(&record.target_id)?
            .into_iter()
            .next()
            .unwrap_or_default();
        ensure_removable(&record, &agent_key, source.as_deref())?;
        entries.push((agent_key, record));
    }
    for (agent_key, record) in &entries {
        remove_record(store, agent_key, record, source.as_deref(), context)?;
    }
    Ok(())
}

fn remove_record(
    store: &Store,
    agent_key: &str,
    record: &DeploymentRecord,
    source: Option<&Path>,
    context: &OperationContext,
) -> Result<DeploymentOutcome> {
    let final_path = Path::new(&record.target_root).join(&record.dir_name);
    let state = authorize::classify(&final_path, source);

    match (record.mode, &state) {
        (_, EntryState::Missing) => {
            store.clear_deployment(&record.target_id, &record.skill_id)?;
            context.deployment_changed();
            Ok(DeploymentOutcome {
                agent_key: agent_key.to_owned(),
                skill_id: record.skill_id.clone(),
                enabled: false,
                mode: Some(record.mode),
                changed: true,
                warning: None,
                warning_path: None,
            })
        }
        (DeployMode::Link, EntryState::LinkToSkill) => {
            remove_link(store, agent_key, record, &final_path, source, context)
        }
        (DeployMode::Copy, EntryState::RealDirectory) => {
            remove_copy(store, agent_key, record, &final_path, context)
        }
        (_, state) => Err(record_mismatch(
            &final_path,
            agent_key,
            &record.skill_id,
            &record.mode,
            state,
        )),
    }
}

/// The refusal for a recorded deployment whose site is not what it recorded.
fn record_mismatch(
    final_path: &Path,
    agent_key: &str,
    skill_id: &str,
    mode: &DeployMode,
    state: &EntryState,
) -> AppError {
    let (reason, detail) = authorize::blocked_reason(state);
    let reason = if matches!(
        (mode, state),
        (DeployMode::Copy, EntryState::LinkToSkill) | (DeployMode::Link, EntryState::RealDirectory)
    ) {
        "mode_conflict"
    } else {
        reason
    };
    refusal(
        reason,
        Some(final_path),
        agent_key,
        skill_id,
        *mode,
        Some(*mode),
        detail.unwrap_or_else(|| {
            format!(
                "the recorded deployment is not what is on disk: {}",
                final_path.display()
            )
        }),
    )
}

/// Checks one recorded site can be removed without touching the disk.
fn ensure_removable(
    record: &DeploymentRecord,
    agent_key: &str,
    source: Option<&Path>,
) -> Result<()> {
    let final_path = Path::new(&record.target_root).join(&record.dir_name);
    let state = authorize::classify(&final_path, source);
    match (record.mode, &state) {
        (_, EntryState::Missing) | (DeployMode::Link, EntryState::LinkToSkill) => Ok(()),
        (DeployMode::Copy, EntryState::RealDirectory) => {
            let Some(expected) = record.deployed_hash.as_deref() else {
                return Err(refusal(
                    "baseline_missing",
                    Some(&final_path),
                    agent_key,
                    &record.skill_id,
                    DeployMode::Copy,
                    Some(DeployMode::Copy),
                    "the copy has no baseline to check it against",
                ));
            };
            match baseline::matches(&final_path, expected) {
                Ok(true) => Ok(()),
                Ok(false) => Err(refusal(
                    "copy_modified",
                    Some(&final_path),
                    agent_key,
                    &record.skill_id,
                    DeployMode::Copy,
                    Some(DeployMode::Copy),
                    "the copy was changed; it is kept",
                )),
                Err(error) => Err(refusal(
                    "unreadable",
                    Some(&final_path),
                    agent_key,
                    &record.skill_id,
                    DeployMode::Copy,
                    Some(DeployMode::Copy),
                    format!("the copy could not be checked: {error}"),
                )),
            }
        }
        (_, state) => Err(record_mismatch(
            &final_path,
            agent_key,
            &record.skill_id,
            &record.mode,
            state,
        )),
    }
}

fn remove_link(
    store: &Store,
    agent_key: &str,
    record: &DeploymentRecord,
    final_path: &Path,
    source: Option<&Path>,
    context: &OperationContext,
) -> Result<DeploymentOutcome> {
    let pending = new_pending(PendingSpec {
        operation: PendingOperation::Remove,
        agent_key,
        target_id: &record.target_id,
        skill_id: &record.skill_id,
        dir_name: &record.dir_name,
        mode: record.mode,
        final_path,
        staging_path: None,
        backup_path: None,
    });
    store.insert_pending(&pending)?;

    if let Err(error) = link::remove(final_path) {
        let _ = store.delete_pending(&pending.id);
        return Err(refusal(
            "remove_failed",
            Some(final_path),
            agent_key,
            &record.skill_id,
            DeployMode::Link,
            Some(DeployMode::Link),
            format!("the link could not be removed: {error}"),
        ));
    }

    if let Err(error) =
        store.commit_deployment_remove(&record.target_id, &record.skill_id, &pending.id)
    {
        if let Some(source) = source
            && link::create(source, final_path).is_ok()
        {
            let _ = store.delete_pending(&pending.id);
            return Err(error);
        }
        return Err(keep_site(
            store,
            &pending,
            &format!(
                "database commit failed ({error}); restoring the link also failed; the link was removed from {}",
                final_path.display()
            ),
            vec![final_path.to_path_buf()],
        ));
    }

    context.deployment_changed();
    Ok(DeploymentOutcome {
        agent_key: agent_key.to_owned(),
        skill_id: record.skill_id.clone(),
        enabled: false,
        mode: Some(DeployMode::Link),
        changed: true,
        warning: None,
        warning_path: None,
    })
}

fn remove_copy(
    store: &Store,
    agent_key: &str,
    record: &DeploymentRecord,
    final_path: &Path,
    context: &OperationContext,
) -> Result<DeploymentOutcome> {
    let Some(expected) = record.deployed_hash.as_deref() else {
        return Err(refusal(
            "baseline_missing",
            Some(final_path),
            agent_key,
            &record.skill_id,
            DeployMode::Copy,
            Some(DeployMode::Copy),
            "the copy has no baseline to check it against",
        ));
    };
    match baseline::matches(final_path, expected) {
        Ok(true) => {}
        Ok(false) => {
            return Err(refusal(
                "copy_modified",
                Some(final_path),
                agent_key,
                &record.skill_id,
                DeployMode::Copy,
                Some(DeployMode::Copy),
                "the copy was changed; it is kept",
            ));
        }
        Err(error) => {
            return Err(refusal(
                "unreadable",
                Some(final_path),
                agent_key,
                &record.skill_id,
                DeployMode::Copy,
                Some(DeployMode::Copy),
                format!("the copy could not be checked: {error}"),
            ));
        }
    }

    let backup_path = final_path
        .parent()
        .ok_or_else(|| AppError::unsafe_path("the deployment path has no parent"))
        .map(|parent| parent.join(format!("{BACKUP_PREFIX}{}", Uuid::new_v4())))?;
    let pending = new_pending(PendingSpec {
        operation: PendingOperation::Remove,
        agent_key,
        target_id: &record.target_id,
        skill_id: &record.skill_id,
        dir_name: &record.dir_name,
        mode: record.mode,
        final_path,
        staging_path: None,
        backup_path: Some(&backup_path),
    });
    store.insert_pending(&pending)?;

    if let Err(error) = copy::move_to_backup(final_path, &backup_path) {
        let _ = store.delete_pending(&pending.id);
        return Err(refusal(
            "remove_failed",
            Some(final_path),
            agent_key,
            &record.skill_id,
            DeployMode::Copy,
            Some(DeployMode::Copy),
            format!("the copy could not be moved aside: {error}"),
        ));
    }

    if let Err(error) =
        store.commit_deployment_remove(&record.target_id, &record.skill_id, &pending.id)
    {
        if copy::restore_backup(&backup_path, final_path).is_ok() {
            let _ = store.delete_pending(&pending.id);
            return Err(error);
        }
        return Err(keep_site(
            store,
            &pending,
            &format!(
                "database commit failed ({error}); restoring the copy also failed; the copy remains at {}",
                backup_path.display()
            ),
            vec![backup_path.clone(), final_path.to_path_buf()],
        ));
    }

    context.deployment_changed();
    let warning = match copy::remove_tree(&backup_path) {
        Ok(()) => None,
        Err(_) => Some("backup_cleanup_failed".to_owned()),
    };
    let warning_path = warning.as_ref().map(|_| paths::display(&backup_path));
    Ok(DeploymentOutcome {
        agent_key: agent_key.to_owned(),
        skill_id: record.skill_id.clone(),
        enabled: false,
        mode: Some(DeployMode::Copy),
        changed: true,
        warning,
        warning_path,
    })
}

/// A deployed copy the app could not bring up to date.
#[derive(Debug, Clone, PartialEq, Eq)]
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

/// Replaces every deployed copy of a Skill with the library's current files.
///
/// A copy was authorized by `ensure_copies_unmodified` earlier in the same
/// local commit; it is checked again before it is replaced. One that cannot be
/// refreshed is reported and left as it was.
pub fn refresh_copies(
    store: &Store,
    repo: &CentralRepo,
    skill: &InstalledSkill,
    context: &OperationContext,
) -> Result<Vec<CopySyncFailure>> {
    refresh_copies_with(store, repo, skill, context, false)
}

/// Replaces every deployed copy with the library's current files, including
/// copies that were changed locally.
pub fn overwrite_copies(
    store: &Store,
    repo: &CentralRepo,
    skill: &InstalledSkill,
    context: &OperationContext,
) -> Result<Vec<CopySyncFailure>> {
    refresh_copies_with(store, repo, skill, context, true)
}

fn refresh_copies_with(
    store: &Store,
    repo: &CentralRepo,
    skill: &InstalledSkill,
    context: &OperationContext,
    allow_modified: bool,
) -> Result<Vec<CopySyncFailure>> {
    let source = repo.skill_path(&skill.root_relpath)?;
    let source_hash = baseline::compute(&source)?;
    let mut failures = Vec::new();
    let mut changed = false;
    for record in store.deployment_records_for_skill(&skill.id)? {
        if record.mode != DeployMode::Copy {
            continue;
        }
        match refresh_copy(store, &source, &source_hash, &record, allow_modified) {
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
    source_hash: &str,
    record: &DeploymentRecord,
    allow_modified: bool,
) -> std::result::Result<bool, CopySyncFailure> {
    let final_path = Path::new(&record.target_root).join(&record.dir_name);
    match fs::symlink_metadata(&final_path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Ok(_) => {}
        Err(error) => {
            return Err(sync_failure(
                &final_path,
                format!("reading it failed: {error}"),
            ));
        }
    }
    if record.deployed_hash.as_deref() == Some(source_hash)
        && (!allow_modified || baseline::matches(&final_path, source_hash).unwrap_or(false))
    {
        return Ok(false);
    }
    if !allow_modified {
        let Some(expected) = record.deployed_hash.as_deref() else {
            return Err(sync_failure(
                &final_path,
                "the copy has no baseline to check it against".to_owned(),
            ));
        };
        match baseline::matches(&final_path, expected) {
            Ok(true) => {}
            Ok(false) => {
                return Err(sync_failure(
                    &final_path,
                    "the copy was changed after it was deployed; it is kept".to_owned(),
                ));
            }
            Err(error) => {
                return Err(sync_failure(
                    &final_path,
                    format!("checking it failed: {error}"),
                ));
            }
        }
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
    let hash = baseline::compute(&staging_root).map_err(|error| {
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
        staging_path: Some(&staging_root),
        backup_path: Some(&backup_path),
    });
    store.insert_pending(&pending).map_err(|error| {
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
        return Err(sync_failure(&final_path, error.message));
    }

    let updated = DeploymentRecord {
        deployed_hash: Some(hash),
        ..record.clone()
    };
    if let Err(error) = store.commit_deployment_add(&updated, &pending.id) {
        let removed = copy::remove_tree(&final_path);
        let restored = copy::restore_backup(&backup_path, &final_path);
        if removed.is_ok() && restored.is_ok() {
            let _ = store.delete_pending(&pending.id);
            return Err(sync_failure(
                &final_path,
                format!("recording the new copy failed: {error}"),
            ));
        }
        let error = keep_site(
            store,
            &pending,
            &format!("recording the new copy failed ({error}); restoring the old copy also failed"),
            vec![backup_path.clone(), final_path.clone()],
        );
        return Err(sync_failure(&final_path, error.message));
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

/// A site the app gave up but could not remove from disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReleaseFailure {
    pub skill_id: String,
    pub path: String,
    pub message: String,
}

/// What releasing an old Skills root left behind.
#[derive(Debug, Default)]
pub struct ReleaseReport {
    /// Records were dropped, so what the library reports as deployed changed.
    pub changed: bool,
    /// Cleanups the app attempted and could not finish; the user must tidy up.
    pub failures: Vec<ReleaseFailure>,
}

/// Gives up what the app deployed under a Skills root an Agent no longer uses.
///
/// Once the Agent points elsewhere, these entries can no longer be retracted
/// through it. A link that still points at its Skill and a copy that still
/// matches its baseline are removed; anything the app cannot vouch for stays on
/// disk as unmanaged content. Records go either way, and a cleanup that failed
/// is reported so the user can remove the rest by hand.
pub fn release_root(
    store: &Store,
    repo: &CentralRepo,
    root: &Path,
    agent_key: &str,
) -> Result<ReleaseReport> {
    let mut report = ReleaseReport::default();
    if let Some(target) = target_for_root(store, root)? {
        let records = store.deployment_records_for_target(&target.id)?;
        report.changed = !records.is_empty();
        for record in records {
            if let Some(failure) = remove_released(store, repo, root, &record) {
                report.failures.push(failure);
            }
        }
        store.forget_target(&target.id)?;
    }
    for marker in store.pending_deployments(Some(agent_key))? {
        if let Err(error) = store.delete_pending(&marker.id) {
            report.failures.push(ReleaseFailure {
                skill_id: marker.skill_id.clone(),
                path: marker.final_path.clone(),
                message: format!("removing the unfinished-deployment marker failed: {error}"),
            });
        }
    }
    Ok(report)
}

fn remove_released(
    store: &Store,
    repo: &CentralRepo,
    root: &Path,
    record: &DeploymentRecord,
) -> Option<ReleaseFailure> {
    let final_path = root.join(&record.dir_name);
    let failure = |message: String| {
        Some(ReleaseFailure {
            skill_id: record.skill_id.clone(),
            path: paths::display(&final_path),
            message,
        })
    };
    match record.mode {
        DeployMode::Link => {
            let source = store
                .skill(&record.skill_id)
                .ok()
                .flatten()
                .and_then(|skill| repo.skill_path(&skill.root_relpath).ok());
            let source = source?;
            // A link that no longer points at its Skill is unmanaged content.
            match link::points_to(&final_path, &source) {
                Ok(true) => {}
                Ok(false) => return None,
                Err(error) => {
                    return failure(format!("checking the link failed: {error}"));
                }
            }
            match link::remove(&final_path) {
                Ok(()) => None,
                Err(error) => failure(format!("removing the link failed: {error}")),
            }
        }
        DeployMode::Copy => {
            let expected = record.deployed_hash.as_deref()?;
            match baseline::matches(&final_path, expected) {
                Ok(true) => {}
                Ok(false) => return None,
                Err(error) => {
                    return failure(format!("checking the copy failed: {error}"));
                }
            }
            match copy::remove_tree(&final_path) {
                Ok(()) => None,
                Err(error) => failure(format!("removing the copy failed: {error}")),
            }
        }
    }
}

/// Reads what unfinished deployments left for one Agent, without changing anything.
pub fn inspect_pending(
    store: &Store,
    repo: &CentralRepo,
    agent_key: &str,
) -> Result<PendingInspection> {
    let mut inspection = PendingInspection::default();
    for marker in store.pending_deployments(Some(agent_key))? {
        if marker.recovery_failed {
            inspection.paused = true;
            inspection.notes.push(marker.final_path.clone());
            continue;
        }
        let record = store.deployment_record(&marker.target_id, &marker.skill_id)?;
        let final_path = Path::new(&marker.final_path);
        let source = store
            .skill(&marker.skill_id)
            .ok()
            .flatten()
            .and_then(|skill| repo.skill_path(&skill.root_relpath).ok());
        let state = authorize::classify(final_path, source.as_deref());
        let backup_exists = marker
            .backup_path
            .as_deref()
            .map(|path| fs::symlink_metadata(path).is_ok())
            .unwrap_or(false);

        match marker.operation {
            PendingOperation::Add => {
                if let Some(backup) = marker.backup_path.as_deref().filter(|_| backup_exists) {
                    inspection.paused = true;
                    inspection
                        .notes
                        .push(format!("{} → {backup}", marker.final_path));
                    continue;
                }
                let expected = match marker.mode {
                    DeployMode::Link => matches!(state, EntryState::LinkToSkill),
                    DeployMode::Copy => matches!(state, EntryState::RealDirectory),
                };
                if record.is_some() || matches!(state, EntryState::Missing) {
                    inspection.notes.push(marker.final_path.clone());
                } else if expected && marker.mode == DeployMode::Link {
                    // The link is verifiably this Skill's; a leftover is reportable.
                    inspection.notes.push(marker.final_path.clone());
                } else {
                    // A leftover copy has no baseline yet, so its completeness is
                    // unknowable; writes stay closed until someone looks.
                    inspection.paused = true;
                    inspection.notes.push(marker.final_path.clone());
                }
            }
            PendingOperation::Remove => {
                if record.is_none() {
                    inspection.notes.push(marker.final_path.clone());
                    continue;
                }
                let unchanged = match marker.mode {
                    DeployMode::Link => matches!(state, EntryState::LinkToSkill),
                    DeployMode::Copy => matches!(state, EntryState::RealDirectory),
                };
                let taken_away = matches!(state, EntryState::Missing);
                if (unchanged && !backup_exists)
                    || (taken_away && (backup_exists || marker.mode == DeployMode::Link))
                {
                    match marker.backup_path.as_deref().filter(|_| backup_exists) {
                        Some(backup) => inspection
                            .notes
                            .push(format!("{} → {backup}", marker.final_path)),
                        None => inspection.notes.push(marker.final_path.clone()),
                    }
                } else {
                    inspection.paused = true;
                    inspection.notes.push(marker.final_path.clone());
                }
            }
        }
    }
    Ok(inspection)
}

/// Which Agents each Skill is recorded as deployed to.
pub fn library_summary(store: &Store) -> Result<Vec<SkillDeploymentSummary>> {
    let custom: HashMap<String, String> = store
        .agent_records()?
        .into_iter()
        .map(|record| (record.key, record.display_name))
        .collect();
    let mut grouped: Vec<SkillDeploymentSummary> = Vec::new();
    for (skill_id, agent_key) in store.deployment_summary()? {
        let display_name = registry::adapter(&agent_key)
            .map(|adapter| adapter.display_name.to_owned())
            .or_else(|| custom.get(&agent_key).cloned())
            .unwrap_or_else(|| agent_key.clone());
        let entry = SkillDeploymentSummary {
            skill_id: skill_id.clone(),
            agents: vec![DeploymentAgent {
                key: agent_key,
                display_name,
            }],
        };
        match grouped.last_mut() {
            Some(last) if last.skill_id == skill_id => last.agents.extend(entry.agents),
            _ => grouped.push(entry),
        }
    }
    Ok(grouped)
}

fn candidate_for(
    repo: &CentralRepo,
    root: &Path,
    skill: &InstalledSkill,
    record: Option<&DeploymentRecord>,
    occupied: &HashMap<String, String>,
) -> DeploymentCandidate {
    let dir_name = record
        .map(|record| record.dir_name.clone())
        .unwrap_or_else(|| library_dir_name(&skill.root_relpath).to_owned());
    let final_path = root.join(&dir_name);
    let source = repo.skill_path(&skill.root_relpath);
    let source_ok = source.as_ref().is_ok_and(|path| {
        fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink())
    });

    if let Some(record) = record {
        let detail = match &source {
            Ok(source) => match (record.mode, authorize::classify(&final_path, Some(source))) {
                (DeployMode::Link, EntryState::LinkToSkill) => None,
                (DeployMode::Copy, EntryState::RealDirectory) => None,
                (_, EntryState::Missing) => Some("deployment_missing".to_owned()),
                (_, state) => Some(
                    authorize::blocked_reason(&state)
                        .1
                        .unwrap_or_else(|| "entry_differs".to_owned()),
                ),
            },
            Err(_) => Some("skill_files_missing".to_owned()),
        };
        return DeploymentCandidate {
            skill_id: skill.id.clone(),
            display_name: skill.display_name.clone(),
            state: CandidateState::Deployed,
            mode: Some(record.mode),
            reason: None,
            detail,
        };
    }
    if !source_ok {
        return DeploymentCandidate {
            skill_id: skill.id.clone(),
            display_name: skill.display_name.clone(),
            state: CandidateState::Blocked,
            mode: None,
            reason: Some("skill_missing".to_owned()),
            detail: source.ok().map(|path| paths::display(&path)),
        };
    }
    let dir_key = paths::name_key(&dir_name);
    if let Some(other) = occupied.get(&dir_key) {
        return DeploymentCandidate {
            skill_id: skill.id.clone(),
            display_name: skill.display_name.clone(),
            state: CandidateState::Blocked,
            mode: None,
            reason: Some("name_taken".to_owned()),
            detail: Some(other.clone()),
        };
    }
    let source = source.expect("a checked skill path");
    match authorize::classify(&final_path, Some(&source)) {
        EntryState::Missing => DeploymentCandidate {
            skill_id: skill.id.clone(),
            display_name: skill.display_name.clone(),
            state: CandidateState::Available,
            mode: None,
            reason: None,
            detail: None,
        },
        state => {
            let (reason, detail) = authorize::blocked_reason(&state);
            DeploymentCandidate {
                skill_id: skill.id.clone(),
                display_name: skill.display_name.clone(),
                state: CandidateState::Blocked,
                mode: None,
                reason: Some(reason.to_owned()),
                detail: detail.or_else(|| Some(paths::display(&final_path))),
            }
        }
    }
}

pub(crate) fn target_for_root(store: &Store, root: &Path) -> Result<Option<DeployTargetRecord>> {
    Ok(store
        .deploy_targets()?
        .into_iter()
        .find(|target| paths::same_path(Path::new(&target.root_path), root)))
}

pub(crate) fn validate_source(source: &Path) -> Result<()> {
    match fs::symlink_metadata(source) {
        Ok(metadata) if metadata.is_dir() && !crate::core::agents::common::is_link(&metadata) => {
            Ok(())
        }
        Ok(_) => Err(AppError::new(
            ErrorCode::Conflict,
            "the skill directory is not a real directory",
        )
        .with_details(json!({ "reason": "skill_invalid", "path": paths::display(source) }))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Err(AppError::new(
            ErrorCode::NotFound,
            "the skill files are missing from the library",
        )
        .with_details(json!({ "reason": "skill_missing", "path": paths::display(source) }))),
        Err(error) => Err(AppError::new(
            ErrorCode::Io,
            format!("cannot read the skill directory: {error}"),
        )
        .with_details(json!({ "reason": "skill_unreadable", "path": paths::display(source) }))),
    }
}

/// Creates the Skills root on the first deployment, and nothing else.
pub(crate) fn ensure_root(root: &Path) -> Result<()> {
    match fs::symlink_metadata(root) {
        Ok(metadata) if crate::core::agents::common::is_link(&metadata) => {
            match fs::metadata(root) {
                Ok(metadata) if metadata.is_dir() => Ok(()),
                Ok(_) => Err(AppError::invalid_path(format!(
                    "the agent directory is not a directory: {}",
                    root.display()
                ))),
                Err(error) => Err(AppError::new(ErrorCode::Io, error.to_string())),
            }
        }
        Ok(metadata) if metadata.is_dir() => Ok(()),
        Ok(_) => Err(AppError::invalid_path(format!(
            "the agent directory is not a directory: {}",
            root.display()
        ))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut current = root.parent();
            while let Some(path) = current {
                match fs::metadata(path) {
                    Ok(metadata) if metadata.is_dir() => break,
                    Ok(_) => {
                        return Err(AppError::invalid_path(format!(
                            "a parent of the agent directory is not a directory: {}",
                            path.display()
                        )));
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        current = path.parent();
                    }
                    Err(error) => {
                        return Err(AppError::new(ErrorCode::Io, error.to_string()));
                    }
                }
            }
            fs::create_dir_all(root)?;
            Ok(())
        }
        Err(error) => Err(AppError::new(ErrorCode::Io, error.to_string())),
    }
}

pub(crate) struct PendingSpec<'a> {
    pub(crate) operation: PendingOperation,
    pub(crate) agent_key: &'a str,
    pub(crate) target_id: &'a str,
    pub(crate) skill_id: &'a str,
    pub(crate) dir_name: &'a str,
    pub(crate) mode: DeployMode,
    pub(crate) final_path: &'a Path,
    pub(crate) staging_path: Option<&'a Path>,
    pub(crate) backup_path: Option<&'a Path>,
}

pub(crate) fn new_pending(spec: PendingSpec<'_>) -> PendingDeployment {
    PendingDeployment {
        id: Uuid::new_v4().to_string(),
        operation: spec.operation,
        agent_key: spec.agent_key.to_owned(),
        target_id: spec.target_id.to_owned(),
        skill_id: spec.skill_id.to_owned(),
        dir_name: spec.dir_name.to_owned(),
        mode: spec.mode,
        final_path: paths::display(spec.final_path),
        staging_path: spec.staging_path.map(paths::display),
        backup_path: spec.backup_path.map(paths::display),
        recovery_failed: false,
        created_at: Utc::now().timestamp_millis(),
    }
}

fn unchanged(agent_key: &str, skill_id: &str, mode: Option<DeployMode>) -> DeploymentOutcome {
    DeploymentOutcome {
        agent_key: agent_key.to_owned(),
        skill_id: skill_id.to_owned(),
        enabled: false,
        mode,
        changed: false,
        warning: None,
        warning_path: None,
    }
}

pub(crate) fn refusal(
    reason: &str,
    path: Option<&Path>,
    agent_key: &str,
    skill_id: &str,
    requested: DeployMode,
    actual: Option<DeployMode>,
    message: impl Into<String>,
) -> AppError {
    let mut details = json!({
        "reason": reason,
        "agent": agent_key,
        "skill": skill_id,
        "requested_mode": requested.as_str(),
    });
    if let Some(path) = path {
        details["path"] = json!(paths::display(path));
    }
    if let Some(actual) = actual {
        details["actual_mode"] = json!(actual.as_str());
    }
    AppError::new(ErrorCode::Conflict, message).with_details(details)
}

fn link_failure(agent_key: &str, skill_id: &str, final_path: &Path, message: &str) -> AppError {
    AppError::new(
        ErrorCode::Io,
        format!("creating the link failed: {message}"),
    )
    .retryable(true)
    .with_details(json!({
        "reason": "link_failed",
        "agent": agent_key,
        "skill": skill_id,
        "path": paths::display(final_path),
        "requested_mode": "link",
    }))
}

pub(crate) fn keep_site(
    store: &Store,
    pending: &PendingDeployment,
    message: &str,
    paths_to_report: Vec<PathBuf>,
) -> AppError {
    // The marker stays and now says the Agent must not be written to.
    let _ = store.mark_pending_recovery_failed(&pending.id);
    AppError::new(ErrorCode::Internal, message).with_details(json!({
        "reason": "recovery_failed",
        "agent": pending.agent_key,
        "skill": pending.skill_id,
        "paths": paths_to_report.iter().map(|path| paths::display(path)).collect::<Vec<_>>(),
        "marker": pending.id,
    }))
}

fn rollback_add_link(
    store: &Store,
    pending: &PendingDeployment,
    final_path: &Path,
    source: &Path,
    error: AppError,
) -> AppError {
    match link::points_to(final_path, source) {
        Ok(true) => match link::remove(final_path) {
            Ok(()) => {
                let _ = store.delete_pending(&pending.id);
                error
            }
            Err(rollback) => keep_site(
                store,
                pending,
                &format!(
                    "database commit failed ({error}); removing the new link also failed ({rollback}); the link remains at {}",
                    final_path.display()
                ),
                vec![final_path.to_path_buf()],
            ),
        },
        _ => keep_site(
            store,
            pending,
            &format!(
                "database commit failed ({error}); the link at {} is no longer the one just created",
                final_path.display()
            ),
            vec![final_path.to_path_buf()],
        ),
    }
}
