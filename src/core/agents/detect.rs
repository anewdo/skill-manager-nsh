use std::fs;
use std::path::Path;

use super::common::ResolvedAgent;
use super::registry::{self, AgentAdapter};
use crate::core::model::AgentRecord;

/// A built-in Agent's paths always come from the registry: it has no row, and
/// nothing about its directory or deployment is configurable per Agent.
pub fn resolve_builtin(adapter: &AgentAdapter, home: &Path) -> ResolvedAgent {
    let skills_path = registry::skills_path(adapter, home);
    let main_path = registry::detection_path(adapter, home);

    ResolvedAgent {
        key: adapter.key.to_owned(),
        display_name: adapter.display_name.to_owned(),
        is_custom: false,
        detected: main_path.exists(),
        main_path,
        skills_path,
        project_skills_path: Some(adapter.project_skills_dir.to_owned()),
    }
}

pub fn resolve_custom(record: &AgentRecord) -> ResolvedAgent {
    let skills_path = Path::new(&record.global_skills_path).to_path_buf();

    ResolvedAgent {
        key: record.key.clone(),
        display_name: record.display_name.clone(),
        is_custom: true,
        detected: true,
        main_path: skills_path.clone(),
        skills_path,
        project_skills_path: record.project_skills_path.clone(),
    }
}

pub fn directory_exists(path: &Path) -> bool {
    fs::metadata(path)
        .map(|metadata| metadata.is_dir())
        .unwrap_or(false)
}
