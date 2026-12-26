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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SourceType {
    #[serde(rename = "github")]
    GitHub,
    #[serde(rename = "well_known")]
    WellKnown,
    #[serde(rename = "folder")]
    Folder,
    #[serde(rename = "zip")]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalState {
    Unknown,
    Clean,
    Modified,
    Missing,
}

string_enum!(LocalState, {
    Unknown => "unknown",
    Clean => "clean",
    Modified => "modified",
    Missing => "missing"
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeployMode {
    Link,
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeployScope {
    Global,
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
    pub project_path: Option<String>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    /// The full-tree digest of a copy deployment; null for a link.
    pub deployed_hash: Option<String>,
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
    pub staging_path: Option<String>,
    pub backup_path: Option<String>,
    /// Set when a rollback could not put the filesystem back; writes stay closed.
    pub recovery_failed: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateState {
    Unknown,
    UpToDate,
    Available,
    CheckFailed,
}

string_enum!(UpdateState, {
    Unknown => "unknown",
    UpToDate => "up_to_date",
    Available => "available",
    CheckFailed => "check_failed"
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationProgress {
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// Bytes received so far, when the transport reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// Total bytes, when the transport knows them before the transfer ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub cancellable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillSource {
    pub source_type: SourceType,
    pub source_key: String,
    /// 市场条目标识；实际目录解析后仍保留，用于关联市场安装状态。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marketplace_skill_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    /// URL 来源保存完整 refs/heads 或 refs/tags；市场来源为空，跟随当前默认分支。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
    /// 已解析的仓库内目录；仓库根为 ""，尚未解析的市场条目为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subpath: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// 本地导入来源的规范化绝对路径：文件夹为 Skill 目录，ZIP 为压缩包路径。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

impl SkillSource {
    pub fn is_remote(&self) -> bool {
        self.source_type.is_remote()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InstalledSkill {
    pub id: String,
    pub display_name: String,
    pub root_relpath: String,
    pub root_key: String,
    pub source: Option<SkillSource>,
    pub installed_revision: Option<String>,
    pub remote_revision: Option<String>,
    pub baseline_hash: Option<String>,
    pub current_hash: Option<String>,
    pub local_state: LocalState,
    pub update_state: UpdateState,
    pub update_checked_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeletedItem {
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateConflictPolicy {
    Reject,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Language {
    #[default]
    ZhCn,
    En,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    Light,
    Dark,
    #[default]
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProxyMode {
    #[default]
    System,
    None,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ProxySettings {
    pub mode: ProxyMode,
    pub custom_url: Option<String>,
}

/// A prefix proxy placed in front of GitHub URLs, such as
/// `https://gh-proxy.com/https://github.com/owner/repo.git`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    /// The height the sidebar's Workspace section asks for, in points; mirrors
    /// `DEFAULT_SIDEBAR_WORKSPACE_HEIGHT` in `lib/settings.ts`.
    #[serde(default = "sidebar_workspace_height_default")]
    pub sidebar_workspace_height: u32,
    /// The height the sidebar's Presets section asks for, in points; mirrors
    /// `DEFAULT_SIDEBAR_PRESETS_HEIGHT` in `lib/settings.ts`.
    #[serde(default = "sidebar_presets_height_default")]
    pub sidebar_presets_height: u32,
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

fn sidebar_workspace_height_default() -> u32 {
    168
}

fn sidebar_presets_height_default() -> u32 {
    184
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
            sidebar_workspace_height: sidebar_workspace_height_default(),
            sidebar_presets_height: sidebar_presets_height_default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConnectivityCheck {
    pub target: String,
    pub ok: bool,
    pub latency_ms: u64,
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
        assert_eq!(saved.sidebar_workspace_height, 168);
        assert_eq!(saved.sidebar_presets_height, 184);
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
