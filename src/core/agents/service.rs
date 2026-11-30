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

pub fn list(store: &Store, home: &Path) -> Result<Vec<AgentSummary>> {
    let records = store.agent_records()?;
    let hidden = store.settings()?.hidden_agents;
    let mut summaries = Vec::new();

    for adapter in registry::FIRST_BATCH.iter() {
        let record = records.iter().find(|record| record.key == adapter.key);
        let agent = detect::resolve_builtin(adapter, record, home);
        summaries.push(summary(&agent, &hidden));
    }

    let mut custom: Vec<&AgentRecord> = records
        .iter()
        .filter(|record| record.is_custom && registry::adapter(&record.key).is_none())
        .collect();
    custom.sort_by(|left, right| {
        custom_name(left)
            .to_lowercase()
            .cmp(&custom_name(right).to_lowercase())
            .then_with(|| left.key.cmp(&right.key))
    });
    for record in custom {
        summaries.push(summary(&detect::resolve_custom(record), &hidden));
    }

    Ok(summaries)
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

fn resolve(store: &Store, agent_key: &str, home: &Path) -> Result<ResolvedAgent> {
    if let Some(adapter) = registry::adapter(agent_key) {
        let record = store.agent_record(agent_key)?;
        return Ok(detect::resolve_builtin(adapter, record.as_ref(), home));
    }
    match store.agent_record(agent_key)? {
        Some(record) if record.is_custom => Ok(detect::resolve_custom(&record)),
        _ => Err(AppError::new(
            ErrorCode::NotFound,
            format!("unknown agent: {agent_key}"),
        )),
    }
}

fn summary(agent: &ResolvedAgent, hidden: &[String]) -> AgentSummary {
    AgentSummary {
        key: agent.key.clone(),
        display_name: agent.display_name.clone(),
        is_custom: agent.is_custom,
        enabled: agent.enabled,
        detected: agent.detected,
        configured: agent.configured,
        visible: !hidden.iter().any(|key| key == &agent.key),
        main_path: paths::display(&agent.main_path),
        skills_path: paths::display(&agent.skills_path),
        path_exists: detect::directory_exists(&agent.skills_path),
        mode: agent.mode,
    }
}

fn custom_name(record: &AgentRecord) -> &str {
    record
        .display_name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(&record.key)
}
