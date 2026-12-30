use nsh_core::prelude::JsObject;
use serde::{Deserialize, Serialize};

use crate::core::model::{InstalledSkill, SkillSource};
use crate::core::sources::common::{DownloadedSkill, canonical_source};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct GitIdentity {
    pub reference: String,
    pub root: String,
    pub revision: String,
    pub tree: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct GitVerification {
    pub source: SkillSource,
    pub identity: GitIdentity,
    #[prop(nullable)]
    pub baseline_hash: Option<String>,
    pub content_hash: String,
}

impl GitVerification {
    pub fn from_download(
        skill: &InstalledSkill,
        downloaded: &DownloadedSkill,
        hash: &str,
    ) -> Option<Self> {
        Some(Self {
            source: canonical_source(skill.source.clone()?).ok()?,
            identity: downloaded.git_identity.clone()?,
            baseline_hash: skill.baseline_hash.clone(),
            content_hash: hash.to_string(),
        })
    }
}
