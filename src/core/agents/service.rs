use std::path::Path;

use super::common::ResolvedAgent;
use super::detect;
use super::registry;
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

/// Where an Agent goes in the user's own order; one left out follows all of them.
fn rank(order: &[String], key: &str) -> usize {
    order
        .iter()
        .position(|item| item == key)
        .unwrap_or(usize::MAX)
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
