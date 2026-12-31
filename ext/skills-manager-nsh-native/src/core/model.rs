use std::path::Path;

use nsh_core::prelude::{JsObject, PropEnum};
use serde::{Deserialize, Serialize};

use super::error::{AppError, Result};
use super::metadata::SkillMetadata;

macro_rules! string_enum {
    ($type:ty, {$($variant:ident => $value:literal),+ $(,)?}) => {
        impl $type {
            pub fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $value),+
                }
            }

            pub fn parse(value: &str) -> Result<Self> {
                match value {
                    $($value => Ok(Self::$variant),)+
                    _ => Err(AppError::database(format!(
                        "invalid {} value: {value}",
                        stringify!($type)
                    ))),
                }
            }
        }
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
pub enum SourceType {
    #[serde(rename = "github")]
    #[prop(rename = "github")]
    GitHub,
    #[serde(rename = "well_known")]
    #[prop(rename = "well_known")]
    WellKnown,
    #[serde(rename = "folder")]
    #[prop(rename = "folder")]
    Folder,
    #[serde(rename = "zip")]
    #[prop(rename = "zip")]
    Zip,
}

string_enum!(SourceType, {
    GitHub => "github",
    WellKnown => "well_known",
    Folder => "folder",
    Zip => "zip"
});

impl SourceType {
    /// Whether this source can be downloaded or updated from a remote.
    pub fn is_remote(self) -> bool {
        matches!(self, Self::GitHub | Self::WellKnown)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum LocalState {
    #[prop(rename = "unknown")]
    Unknown,
    #[prop(rename = "clean")]
    Clean,
    #[prop(rename = "modified")]
    Modified,
    #[prop(rename = "missing")]
    Missing,
}

string_enum!(LocalState, {
    Unknown => "unknown",
    Clean => "clean",
    Modified => "modified",
    Missing => "missing"
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum DeployMode {
    #[prop(rename = "link")]
    Link,
    #[prop(rename = "copy")]
    Copy,
}

string_enum!(DeployMode, {
    Link => "link",
    Copy => "copy"
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRecord {
    pub key: String,
    pub display_name: String,
    /// User-level absolute Skills directory.
    pub global_skills_path: String,
    /// Skills directory relative to a project root, if the Agent deploys into projects.
    pub project_skills_path: Option<String>,
}

/// Whether a Target belongs to the user's workspace or to one project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum DeployScope {
    #[prop(rename = "global")]
    Global,
    #[prop(rename = "project")]
    Project,
}

string_enum!(DeployScope, {
    Global => "global",
    Project => "project"
});

/// One real Skills directory that Agents share.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployTargetRecord {
    pub id: String,
    pub scope: DeployScope,
    /// The directory itself, absolute.
    pub root_path: String,
    pub root_key: String,
    /// The project root, absolute, for a project Target only.
    pub project_root: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PresetRecord {
    pub id: String,
    pub name: String,
    pub name_key: String,
    pub icon: Option<String>,
    pub sort_order: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct AgentDeploymentRecord {
    pub skill_id: String,
    pub dir_name: String,
    pub dir_key: String,
    pub mode: DeployMode,
}

/// One recorded deployment, with the Target it belongs to and the copy baseline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeploymentRecord {
    pub target_id: String,
    pub target_root: String,
    pub skill_id: String,
    pub dir_name: String,
    pub dir_key: String,
    pub mode: DeployMode,
    /// 副本修改保护摘要：资源核对路径和大小，其余文件核对原始字节；链接为空。
    pub deployed_hash: Option<String>,
    /// 上次成功发布副本的完整原始内容版本，用于判断是否需要同步。
    pub deployed_version_hash: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingOperation {
    Add,
    Remove,
}

string_enum!(PendingOperation, {
    Add => "add",
    Remove => "remove"
});

/// The smallest record of a formal file change that has not committed yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingDeployment {
    pub id: String,
    pub operation: PendingOperation,
    pub agent_key: String,
    pub target_id: String,
    pub skill_id: String,
    pub dir_name: String,
    pub mode: DeployMode,
    pub final_path: String,
    pub backup_path: Option<String>,
    /// Set when a rollback could not put the filesystem back; writes stay closed.
    pub recovery_failed: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum UpdateState {
    #[prop(rename = "unknown")]
    Unknown,
    #[prop(rename = "up_to_date")]
    UpToDate,
    #[prop(rename = "available")]
    Available,
    #[prop(rename = "check_failed")]
    CheckFailed,
}

string_enum!(UpdateState, {
    Unknown => "unknown",
    UpToDate => "up_to_date",
    Available => "available",
    CheckFailed => "check_failed"
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct OperationProgress {
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub current: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub total: Option<u64>,
    /// Bytes received so far, when the transport reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub bytes: Option<u64>,
    /// Total bytes, when the transport knows them before the transfer ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub bytes_total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub detail: Option<String>,
    pub cancellable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct SkillSource {
    pub source_type: SourceType,
    pub source_key: String,
    /// 市场条目标识；实际目录解析后仍保留，用于关联市场安装状态。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub marketplace_skill_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub repository: Option<String>,
    /// 非默认分支或标签保存完整引用；为空时跟随当前默认分支。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub git_ref: Option<String>,
    /// 已解析的仓库内目录；仓库根为 ""，尚未解析的市场条目为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub subpath: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub url: Option<String>,
    /// 本地导入来源的规范化绝对路径：文件夹为 Skill 目录，ZIP 为压缩包路径。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub digest: Option<String>,
}

impl SkillSource {
    pub fn is_remote(&self) -> bool {
        self.source_type.is_remote()
    }

    /// Canonical lineage of one local folder candidate.
    pub fn folder(path: &Path) -> Self {
        Self {
            source_type: SourceType::Folder,
            source_key: format!("folder:{}", super::agents::paths::path_key(path)),
            marketplace_skill_id: None,
            repository: None,
            git_ref: None,
            subpath: None,
            url: None,
            path: Some(super::agents::paths::display(path)),
            digest: None,
        }
    }

    /// Canonical lineage of one skill directory inside a local ZIP archive.
    pub fn zip(path: &Path, relative_root: &str) -> Self {
        Self {
            source_type: SourceType::Zip,
            source_key: format!(
                "zip:{}#{}",
                super::agents::paths::path_key(path),
                relative_root
            ),
            marketplace_skill_id: None,
            repository: None,
            git_ref: None,
            subpath: Some(relative_root.to_string()),
            url: None,
            path: Some(super::agents::paths::display(path)),
            digest: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct InstalledSkill {
    pub id: String,
    pub display_name: String,
    pub root_relpath: String,
    pub root_key: String,
    #[prop(nullable)]
    pub source: Option<SkillSource>,
    #[prop(nullable)]
    pub installed_revision: Option<String>,
    #[prop(nullable)]
    pub remote_revision: Option<String>,
    #[prop(nullable)]
    pub baseline_hash: Option<String>,
    #[prop(nullable)]
    pub protection_hash: Option<String>,
    #[prop(nullable)]
    pub current_hash: Option<String>,
    pub local_state: LocalState,
    pub update_state: UpdateState,
    #[prop(nullable)]
    pub update_checked_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    #[prop(nullable)]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalSkillInfo {
    pub state: LocalState,
    pub path: String,
    pub current_hash: Option<String>,
    pub file_count: Option<u64>,
    pub total_bytes: Option<u64>,
    pub metadata: Option<SkillMetadata>,
    pub skill_md: Option<String>,
    pub skill_md_error: Option<AppError>,
    pub inspected_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SkillDetail {
    pub skill: InstalledSkill,
    pub local: LocalSkillInfo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct DeletedItem {
    pub id: String,
    pub display_name: String,
    /// Set when the database row was removed but leftover files could not be
    /// cleaned up; startup staging cleanup will retry the leftovers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[prop(skip_none)]
    pub cleanup_warning: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum UpdateConflictPolicy {
    #[prop(rename = "reject")]
    Reject,
    #[prop(rename = "overwrite")]
    Overwrite,
}

impl UpdateConflictPolicy {
    pub fn from_request(value: &str) -> Result<Self> {
        match value {
            "reject" => Ok(Self::Reject),
            "overwrite" => Ok(Self::Overwrite),
            _ => Err(AppError::invalid_input(format!(
                "unsupported update conflict policy: {value}"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum Language {
    #[default]
    #[prop(rename = "zh_cn")]
    ZhCn,
    #[prop(rename = "en")]
    En,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    #[prop(rename = "light")]
    Light,
    #[prop(rename = "dark")]
    Dark,
    #[default]
    #[prop(rename = "system")]
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "snake_case")]
pub enum ProxyMode {
    #[default]
    #[prop(rename = "system")]
    System,
    #[prop(rename = "none")]
    None,
    #[prop(rename = "custom")]
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, JsObject)]
pub struct ProxySettings {
    pub mode: ProxyMode,
    #[prop(nullable)]
    pub custom_url: Option<String>,
}

/// A prefix proxy placed in front of GitHub URLs, such as
/// `https://gh-proxy.com/https://github.com/owner/repo.git`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
#[prop(rename = "GithubMirrorSettings")]
pub struct GithubMirror {
    pub enabled: bool,
    pub url: String,
}

impl Default for GithubMirror {
    fn default() -> Self {
        Self {
            enabled: false,
            url: "https://gh-proxy.com".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct Settings {
    pub language: Language,
    pub theme: Theme,
    pub proxy: ProxySettings,
    #[serde(default)]
    pub github_mirror: GithubMirror,
    #[serde(default = "show_market_avatars_default")]
    pub show_market_avatars: bool,
    /// Agents the user hid from the navigation; display only.
    #[serde(default)]
    pub hidden_agents: Vec<String>,
    /// The order the user dragged the Agents into; keys left out keep their default place after it.
    #[serde(default)]
    pub agent_order: Vec<String>,
    /// How new deployments are made; existing ones keep the mode they used.
    #[serde(default = "deploy_mode_default")]
    pub deploy_mode: DeployMode,
    /// Whether stale remote Skills are checked silently in the background.
    #[serde(default = "auto_check_updates_default")]
    pub auto_check_updates: bool,
    /// How often each remote Skill is checked, in hours.
    #[serde(default = "update_check_interval_hours_default")]
    pub update_check_interval_hours: u32,
    /// Project roots the user has chosen in the Workspace page; most recent first.
    #[serde(default)]
    pub project_history: Vec<String>,
}

fn show_market_avatars_default() -> bool {
    true
}

fn deploy_mode_default() -> DeployMode {
    DeployMode::Link
}

fn auto_check_updates_default() -> bool {
    true
}

fn update_check_interval_hours_default() -> u32 {
    3
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            language: Language::default(),
            theme: Theme::default(),
            proxy: ProxySettings::default(),
            github_mirror: GithubMirror::default(),
            show_market_avatars: show_market_avatars_default(),
            hidden_agents: Vec::new(),
            agent_order: Vec::new(),
            deploy_mode: deploy_mode_default(),
            auto_check_updates: auto_check_updates_default(),
            update_check_interval_hours: update_check_interval_hours_default(),
            project_history: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, PropEnum)]
pub enum ConnectivityTarget {
    #[prop(rename = "github")]
    GitHub,
    #[prop(rename = "skills_sh")]
    SkillsSh,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsObject)]
pub struct ConnectivityCheck {
    pub target: ConnectivityTarget,
    #[prop(nullable)]
    pub mirror_url: Option<String>,
    pub ok: bool,
    pub latency_ms: u64,
    #[prop(nullable)]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn older_saved_settings_take_defaults() {
        let saved = serde_json::from_value::<Settings>(serde_json::json!({
            "language": "en",
            "theme": "dark",
            "proxy": { "mode": "system", "custom_url": null }
        }))
        .unwrap();

        assert_eq!(saved.language, Language::En);
        assert!(saved.show_market_avatars);
        assert!(saved.hidden_agents.is_empty());
        assert_eq!(saved.deploy_mode, DeployMode::Link);
        assert!(saved.auto_check_updates);
        assert_eq!(saved.update_check_interval_hours, 3);
        assert!(saved.project_history.is_empty());
    }

    #[test]
    fn unknown_enum_values_do_not_deserialize() {
        for value in [
            serde_json::json!({
                "language": "fr",
                "theme": "dark",
                "proxy": { "mode": "system", "custom_url": null }
            }),
            serde_json::json!({
                "language": "en",
                "theme": "blue",
                "proxy": { "mode": "system", "custom_url": null }
            }),
            serde_json::json!({
                "language": "en",
                "theme": "dark",
                "proxy": { "mode": "proxy", "custom_url": null }
            }),
        ] {
            assert!(serde_json::from_value::<Settings>(value).is_err());
        }
    }
}
