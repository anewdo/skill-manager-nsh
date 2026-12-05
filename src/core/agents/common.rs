use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

/// Manifest names treated as a Skill, in priority order.
pub const SKILL_MD_NAMES: [&str; 2] = ["SKILL.md", "skill.md"];

/// The readable SKILL.md of a directory, if any.
///
/// `fs::metadata` follows symlinks and Windows junctions, which is exactly what
/// `fs::read` does later: a linked manifest is equivalent to a real file for
/// read-only observation. A dangling link simply has no readable metadata.
pub fn skill_manifest(directory: &Path) -> Option<PathBuf> {
    SKILL_MD_NAMES
        .iter()
        .map(|name| directory.join(name))
        .find(|path| {
            fs::metadata(path)
                .map(|meta| meta.is_file())
                .unwrap_or(false)
        })
}

/// True for symlinks and Windows reparse points (directory junctions).
pub fn is_link(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentSummary {
    pub key: String,
    pub display_name: String,
    /// A user-configured Agent, with a row of its own.
    pub is_custom: bool,
    /// The Agent's configuration directory exists.
    pub detected: bool,
    pub visible: bool,
    /// The Agent's own directory, where its installation is detected.
    pub main_path: String,
    /// The Skills directory this app scans.
    pub skills_path: String,
    /// The Skills directory relative to a project root; null: global only.
    pub project_skills_path: Option<String>,
    pub path_exists: bool,
    /// An unfinished deployment left a site this app cannot judge.
    pub deploy_paused: bool,
    /// What those unfinished deployments left, for the Agent's page.
    pub deploy_notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAgent {
    pub key: String,
    pub display_name: String,
    pub is_custom: bool,
    pub detected: bool,
    pub main_path: PathBuf,
    pub skills_path: PathBuf,
    pub project_skills_path: Option<String>,
}
