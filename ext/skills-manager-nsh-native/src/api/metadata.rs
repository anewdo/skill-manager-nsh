use nsh_core::prelude::*;

use crate::api::native::js_error;
use crate::core::metadata::{SkillMetadata, parse_skill_md_content};

/// YAML frontmatter parsing for SKILL.md documents.
#[module]
pub struct MetadataNative;

#[module(flat)]
impl MetadataNative {
    /// Parses a SKILL.md document's YAML frontmatter with the Rust parser.
    pub fn parse_skill_manifest(
        content: String,
        label: String,
    ) -> std::result::Result<SkillMetadata, JsError> {
        parse_skill_md_content(&content, &label).map_err(js_error)
    }
}
