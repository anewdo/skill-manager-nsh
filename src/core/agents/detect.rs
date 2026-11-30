use std::fs;
use std::path::Path;

use super::common::ResolvedAgent;
use super::registry::{self, AgentAdapter};
use crate::core::model::AgentRecord;

pub fn resolve_builtin(
    adapter: &AgentAdapter,
    record: Option<&AgentRecord>,
    home: &Path,
) -> ResolvedAgent {
    let configured_path = record.and_then(|record| record.custom_path.as_deref());
    let skills_path = configured_path
        .map(Path::new)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| registry::skills_path(adapter, home));
    let main_path = registry::detection_path(adapter, home);
    let configured = configured_path.is_some();
    let detected = configured || main_path.exists();

    ResolvedAgent {
        key: adapter.key.to_owned(),
        display_name: adapter.display_name.to_owned(),
        is_custom: false,
        enabled: record.map(|record| record.enabled).unwrap_or(true),
        detected,
        configured,
        main_path,
        skills_path,
        mode: record.and_then(|record| record.mode),
    }
}

pub fn resolve_custom(record: &AgentRecord) -> ResolvedAgent {
    let skills_path = Path::new(record.custom_path.as_deref().unwrap_or_default()).to_path_buf();

    ResolvedAgent {
        key: record.key.clone(),
        display_name: record
            .display_name
            .clone()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| record.key.clone()),
        is_custom: true,
        enabled: record.enabled,
        detected: true,
        configured: true,
        main_path: skills_path.clone(),
        skills_path,
        mode: record.mode,
    }
}

pub fn directory_exists(path: &Path) -> bool {
    fs::metadata(path)
        .map(|metadata| metadata.is_dir())
        .unwrap_or(false)
}
