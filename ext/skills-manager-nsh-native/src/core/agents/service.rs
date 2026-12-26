use std::path::Path;

use super::common::ResolvedAgent;
use super::detect;
use super::registry;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::store::Store;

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
