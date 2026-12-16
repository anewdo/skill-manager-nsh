use std::path::Path;

use super::common::{AgentSummary, ResolvedAgent};
use super::detect;
use super::paths;
use super::preview::{self, AgentSkillPreview};
use super::registry;
use super::scan::{self, AgentDirectorySnapshot};
use crate::core::central_repo::CentralRepo;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::AgentRecord;
use crate::core::store::Store;

pub fn resolved_all(store: &Store, home: &Path) -> Result<Vec<ResolvedAgent>> {
    let records = store.agent_records()?;
    let order = store.settings()?.agent_order;
    let mut agents = Vec::new();

    for adapter in registry::FIRST_BATCH.iter() {
        agents.push(detect::resolve_builtin(adapter, home));
    }

    let mut custom: Vec<&AgentRecord> = records
        .iter()
        .filter(|record| registry::adapter(&record.key).is_none())
        .collect();
    custom.sort_by(|left, right| {
        left.display_name
            .to_lowercase()
            .cmp(&right.display_name.to_lowercase())
            .then_with(|| left.key.cmp(&right.key))
    });
    for record in custom {
        agents.push(detect::resolve_custom(record));
    }

    agents.sort_by_key(|agent| rank(&order, &agent.key));
    Ok(agents)
}

pub fn list(store: &Store, repo: &CentralRepo, home: &Path) -> Result<Vec<AgentSummary>> {
    let hidden = store.settings()?.hidden_agents;
    let mut summaries = Vec::new();
    for agent in resolved_all(store, home)? {
        summaries.push(summary(&agent, &hidden, store, repo)?);
    }
    Ok(summaries)
}

/// Where an Agent goes in the user's own order; one left out follows all of them.
fn rank(order: &[String], key: &str) -> usize {
    order
        .iter()
        .position(|item| item == key)
        .unwrap_or(usize::MAX)
}

pub fn directory_snapshot(
    store: &Store,
    repo: &CentralRepo,
    home: &Path,
    agent_key: &str,
) -> Result<AgentDirectorySnapshot> {
    let agent = resolve(store, agent_key, home)?;
    scan::scan(store, repo, &agent.key, &agent.skills_path)
}

/// Reads the SKILL.md of one observed directory entry for an explicit preview.
pub fn skill_preview(
    store: &Store,
    home: &Path,
    agent_key: &str,
    entry_path: &str,
) -> Result<AgentSkillPreview> {
    let agent = resolve(store, agent_key, home)?;
    preview::read(&agent.skills_path, entry_path)
}

pub fn set_visible(store: &Store, agent_key: &str, visible: bool) -> Result<()> {
    let known = registry::adapter(agent_key).is_some() || store.agent_record(agent_key)?.is_some();
    if !known {
        return Err(AppError::new(
            ErrorCode::NotFound,
            format!("unknown agent: {agent_key}"),
        ));
    }

    let mut settings = store.settings()?;
    settings.hidden_agents.retain(|key| key != agent_key);
    if !visible {
        settings.hidden_agents.push(agent_key.to_owned());
        settings.hidden_agents.sort();
    }
    store.save_settings(&settings)
}

/// Saves the order the user dragged the Agents into.
///
/// Only keys the app knows are kept; a repeat keeps the first place. Agents
/// left out of `keys` follow the order it names, in their default order.
pub fn set_order(store: &Store, keys: Vec<String>) -> Result<()> {
    let records = store.agent_records()?;
    let mut order: Vec<String> = Vec::with_capacity(keys.len());
    for key in keys {
        let known =
            registry::adapter(&key).is_some() || records.iter().any(|record| record.key == key);
        if !known {
            return Err(AppError::new(
                ErrorCode::NotFound,
                format!("unknown agent: {key}"),
            ));
        }
        if !order.contains(&key) {
            order.push(key);
        }
    }

    let mut settings = store.settings()?;
    settings.agent_order = order;
    store.save_settings(&settings)
}

pub(crate) fn resolve(store: &Store, agent_key: &str, home: &Path) -> Result<ResolvedAgent> {
    if let Some(adapter) = registry::adapter(agent_key) {
        return Ok(detect::resolve_builtin(adapter, home));
    }
    match store.agent_record(agent_key)? {
        Some(record) => Ok(detect::resolve_custom(&record)),
        None => Err(AppError::new(
            ErrorCode::NotFound,
            format!("unknown agent: {agent_key}"),
        )),
    }
}

fn summary(
    agent: &ResolvedAgent,
    hidden: &[String],
    store: &Store,
    repo: &CentralRepo,
) -> Result<AgentSummary> {
    let inspection = crate::core::deploy::service::inspect_pending(store, repo, &agent.key)?;
    Ok(AgentSummary {
        key: agent.key.clone(),
        display_name: agent.display_name.clone(),
        is_custom: agent.is_custom,
        detected: agent.detected,
        visible: !hidden.iter().any(|key| key == &agent.key),
        main_path: paths::display(&agent.main_path),
        skills_path: paths::display(&agent.skills_path),
        project_skills_path: agent.project_skills_path.clone(),
        path_exists: detect::directory_exists(&agent.skills_path),
        deploy_paused: inspection.paused,
        deploy_notes: inspection.notes,
    })
}
