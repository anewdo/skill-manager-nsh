use std::fs;
use std::path::PathBuf;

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
