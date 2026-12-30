use std::path::Path;

use serde_json::json;

use super::common::{
    MAX_PRESET_NAME_CHARS, PresetDeploymentOutcome, PresetSkillFailure, PresetSyncOutcome,
    PresetTargetView, PresetView,
};
use crate::core::agents::service as agent_service;
use crate::core::central_repo::CentralRepo;
use crate::core::deploy::service::{self as deploy_service, DeploymentScope};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{DeployTargetRecord, OperationProgress, PresetRecord};
use crate::core::operations::OperationContext;
use crate::core::store::Store;

/// Validates a Preset name and returns it trimmed with its case-insensitive key.
pub fn validate_preset_name(raw: &str) -> Result<(String, String)> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(invalid_preset_name("preset name cannot be empty"));
    }
    if name.chars().count() > MAX_PRESET_NAME_CHARS {
        return Err(invalid_preset_name("preset name is too long"));
    }
    if name.chars().any(char::is_control) {
        return Err(invalid_preset_name(
            "preset name cannot contain control characters",
        ));
    }
    Ok((name.to_owned(), name.to_lowercase()))
}

pub fn list_presets(store: &Store) -> Result<Vec<PresetView>> {
    store
        .list_presets()?
        .iter()
        .map(|preset| preset_view(store, preset))
        .collect()
}

pub fn create_preset(store: &Store, name: &str) -> Result<PresetView> {
    let (name, name_key) = validate_preset_name(name)?;
    let record = store.insert_preset(&name, &name_key)?;
    preset_view(store, &record)
}

pub fn rename_preset(store: &Store, id: &str, name: &str) -> Result<PresetView> {
    let (name, name_key) = validate_preset_name(name)?;
    let record = store.rename_preset(id, &name, &name_key)?;
    preset_view(store, &record)
}

pub fn delete_preset(store: &Store, id: &str) -> Result<()> {
    store.delete_preset(id)
}

/// Adds or removes one Skill from a Preset and applies the change to every
/// Target the Preset is switched on for.
pub fn set_preset_membership(
    store: &Store,
    repo: &CentralRepo,
    preset_id: &str,
    skill_id: &str,
    included: bool,
    context: &OperationContext,
) -> Result<PresetSyncOutcome> {
    let preset = store.preset(preset_id)?.ok_or_else(preset_not_found)?;
    let skill = store.skill(skill_id)?.ok_or_else(skill_not_found)?;
    let member_changed = if included {
        store.add_preset_skill(preset_id, skill_id)?
    } else {
        store.remove_preset_skill(preset_id, skill_id)?
    };

    let targets = store.preset_targets(preset_id)?;
    let quiet = context.without_deployment_changed();
    let (changed, skipped, failures) = sync_targets(
        store,
        repo,
        &targets,
        skill_id,
        included,
        &skill.display_name,
        &quiet,
        context,
    )?;

    Ok(PresetSyncOutcome {
        preset_id: preset.id,
        skill_id: skill_id.to_owned(),
        included,
        member_changed,
        changed,
        skipped,
        failures,
    })
}

/// One Preset on/off write for an Agent in a resolved deployment scope.
pub struct PresetDeploymentRequest<'a> {
    pub agent_key: &'a str,
    pub preset_id: &'a str,
    pub scope: DeploymentScope,
    pub enabled: bool,
}

/// Switches one Preset on or off for one Agent in one scope. Members already
/// in the requested state are skipped.
pub fn set_preset_enabled(
    store: &Store,
    repo: &CentralRepo,
    home: &Path,
    request: PresetDeploymentRequest<'_>,
    context: &OperationContext,
) -> Result<PresetDeploymentOutcome> {
    let agent_key = request.agent_key;
    let preset_id = request.preset_id;
    let enabled = request.enabled;
    let preset = store.preset(preset_id)?.ok_or_else(preset_not_found)?;
    let agent = agent_service::resolve(store, agent_key, home)?;
    let skill_ids = store.preset_skill_ids(preset_id)?;
    let resolved = deploy_service::scope_root(store, &agent, home, &request.scope, enabled)?;
    let target = if enabled {
        Some(store.ensure_target(
            &resolved.skills_dir,
            request.scope.deploy_scope(),
            resolved.project_root.as_deref(),
        )?)
    } else {
        deploy_service::find_target(store, &resolved.skills_dir, request.scope.deploy_scope())?
    };
    let Some(target) = target else {
        return Ok(PresetDeploymentOutcome {
            preset_id: preset.id,
            agent_key: agent_key.to_owned(),
            enabled,
            changed: 0,
            skipped: skill_ids.len() as u32,
            failures: Vec::new(),
        });
    };

    deploy_service::ensure_target_writable(store, repo, &target.id)?;
    store.set_target_preset(&target.id, preset_id, enabled)?;
    let quiet = context.without_deployment_changed();
    let total = skill_ids.len();
    let mut changed = 0;
    let mut skipped = 0;
    let mut failures = Vec::new();
    for (index, skill_id) in skill_ids.iter().enumerate() {
        if let Err(error) = quiet.progress(progress(index, total)) {
            finish_deployment_changes(context, changed);
            return Err(error);
        }
        let Some(skill) = store.skill(skill_id)? else {
            skipped += 1;
            continue;
        };
        match sync_skill_on_target(store, repo, &target, skill_id, enabled, &quiet) {
            Ok(true) => changed += 1,
            Ok(false) => skipped += 1,
            Err(error) if error.code == ErrorCode::Cancelled => {
                finish_deployment_changes(context, changed);
                return Err(error);
            }
            Err(error) => failures.push(PresetSkillFailure {
                agent_key: agent_key.to_owned(),
                skill_id: skill_id.clone(),
                skill_name: skill.display_name,
                error,
            }),
        }
    }
    if total > 0
        && let Err(error) = quiet.progress(progress(total, total))
    {
        finish_deployment_changes(context, changed);
        return Err(error);
    }
    finish_deployment_changes(context, changed);

    Ok(PresetDeploymentOutcome {
        preset_id: preset.id,
        agent_key: agent_key.to_owned(),
        enabled,
        changed: changed as u32,
        skipped: skipped as u32,
        failures,
    })
}

#[allow(clippy::too_many_arguments)]
fn sync_targets(
    store: &Store,
    repo: &CentralRepo,
    targets: &[String],
    skill_id: &str,
    enabled: bool,
    skill_name: &str,
    context: &OperationContext,
    outer: &OperationContext,
) -> Result<(u32, u32, Vec<PresetSkillFailure>)> {
    let total = targets.len();
    let mut changed = 0;
    let mut skipped = 0;
    let mut failures = Vec::new();
    for (index, target_id) in targets.iter().enumerate() {
        if let Err(error) = context.progress(progress(index, total)) {
            finish_deployment_changes(outer, changed);
            return Err(error);
        }
        let Some(target) = store.deploy_target(target_id)? else {
            skipped += 1;
            continue;
        };
        let available = if enabled {
            store.ensure_target_root_available(Path::new(&target.root_path), target.scope)
        } else {
            Ok(())
        };
        match available
            .and_then(|()| sync_skill_on_target(store, repo, &target, skill_id, enabled, context))
        {
            Ok(true) => changed += 1,
            Ok(false) => skipped += 1,
            Err(error) if error.code == ErrorCode::Cancelled => {
                finish_deployment_changes(outer, changed);
                return Err(error);
            }
            Err(error) => failures.push(PresetSkillFailure {
                agent_key: primary_agent_key(store, target_id)?,
                skill_id: skill_id.to_owned(),
                skill_name: skill_name.to_owned(),
                error,
            }),
        }
    }
    if total > 0
        && let Err(error) = context.progress(progress(total, total))
    {
        finish_deployment_changes(outer, changed);
        return Err(error);
    }
    finish_deployment_changes(outer, changed);
    Ok((changed as u32, skipped as u32, failures))
}

fn finish_deployment_changes(context: &OperationContext, changed: usize) {
    if changed > 0 {
        context.deployment_changed();
    }
}

/// Applies one member's requested on/off state to a Target, skipping members
/// already in that state.
fn sync_skill_on_target(
    store: &Store,
    repo: &CentralRepo,
    target: &DeployTargetRecord,
    skill_id: &str,
    enabled: bool,
    context: &OperationContext,
) -> Result<bool> {
    let existing = store.deployment_record(&target.id, skill_id)?;
    let should_change = matches!((enabled, existing), (true, None) | (false, Some(_)));
    if !should_change {
        return Ok(false);
    }
    let outcome =
        deploy_service::set_on_target(store, repo, target, skill_id, enabled, None, context)?;
    Ok(outcome.changed)
}

fn preset_view(store: &Store, preset: &PresetRecord) -> Result<PresetView> {
    let skill_ids = store.preset_skill_ids(&preset.id)?;
    let mut enabled_targets = Vec::new();
    for target_id in store.preset_targets(&preset.id)? {
        let Some(target) = store.deploy_target(&target_id)? else {
            continue;
        };
        enabled_targets.push(PresetTargetView {
            id: target.id.clone(),
            scope: target.scope,
            root_path: target.root_path,
            project_root: target.project_root,
            agent_keys: store.target_agents(&target_id)?,
        });
    }
    Ok(PresetView {
        id: preset.id.clone(),
        name: preset.name.clone(),
        skill_ids,
        enabled_targets,
        created_at: preset.created_at,
        updated_at: preset.updated_at,
    })
}

fn primary_agent_key(store: &Store, target_id: &str) -> Result<String> {
    Ok(store
        .target_agents(target_id)?
        .into_iter()
        .next()
        .unwrap_or_default())
}

fn progress(current: usize, total: usize) -> OperationProgress {
    OperationProgress {
        phase: "deploying".to_owned(),
        current: Some(current as u64),
        total: Some(total as u64),
        bytes: None,
        bytes_total: None,
        detail: None,
        cancellable: true,
    }
}

fn invalid_preset_name(message: &str) -> AppError {
    AppError::invalid_input(message).with_details(json!({ "reason": "preset_name_invalid" }))
}

fn preset_not_found() -> AppError {
    AppError::new(ErrorCode::NotFound, "preset was not found")
}

fn skill_not_found() -> AppError {
    AppError::new(ErrorCode::NotFound, "skill was not found")
}
