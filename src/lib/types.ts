import type {
  AppError,
  CopySyncFailure,
  DeletedItem,
  DeployMode,
  InstalledSkill,
  Language,
  LocalReimportConfirmation,
  LocalState,
  OperationEvent as NativeOperationEvent,
  OperationProgress,
  ProxyMode,
  SkillMetadata,
  SkillSource,
  Theme,
  UpdateState,
} from "skills-manager-nsh-native";
import type { WriteLockSet } from "./write-locks";

export type {
  AgentAdapter,
  AgentDeleteResult,
  AgentDeploymentRecord,
  AgentDraft,
  AgentPatch,
  AgentRecord,
  AgentUpdateResult,
  AppError,
  CommitOutcome,
  ConnectivityCheck,
  ConnectivityTarget,
  ContentSummary,
  CopySyncFailure,
  DeletedItem,
  DeployMode,
  DeploymentOutcome,
  DeploymentScope,
  DeployScope,
  DirectoryScan,
  ErrorCode,
  ExtractedArchive,
  GitIdentity,
  GitRemoteTarget,
  GitVerification,
  GithubMirrorSettings,
  InstalledSkill,
  Language,
  LocalReimportConfirmation,
  LocalState,
  OperationProgress,
  PathInfo,
  PendingInspection,
  PreparedUrlRoot,
  Preset,
  PresetDeploymentOutcome,
  PresetSkillFailure,
  PresetSyncOutcome,
  PresetTarget,
  ProxyMode,
  ProxySettings,
  ReleaseFailure,
  RepositorySnapshot,
  ResolvedLocalPath,
  ScannedCandidate,
  ScannedDirectoryEntry,
  Settings,
  SkillDeploymentPair,
  SkillMetadata,
  SkillScanIssue,
  SkillScanResult,
  SkillSource,
  SnapshotCandidate,
  SnapshotSkill,
  SourceType,
  StagedSkill,
  TakeoverOrigin,
  Theme,
  UpdateConflictPolicy,
  UpdateOutcome,
  UpdateState,
  ValidatedUpdate,
} from "skills-manager-nsh-native";

export type LeaderboardKind = "all_time" | "trending" | "hot";
export type InstallStatus = "available" | "queued" | "installing" | "installed";
export type OperationEvent = NativeOperationEvent | { type: "library-metadata-changed" };
export type OperationChange = Exclude<OperationEvent, { type: "progress" }>;

export type OperationState = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type OperationKind =
  | "install"
  | "import_local"
  | "import_url"
  | "check_updates"
  | "apply_update"
  | "delete"
  | "rename"
  | "deploy"
  | "undeploy"
  | "clear_dangling_link"
  | "preset_sync";

export interface OperationLabel {
  name: string;
  source: string;
}

export interface OperationSnapshot {
  id: string;
  kind: OperationKind;
  state: OperationState;
  cancel_requested: boolean;
  label?: OperationLabel;
  /** 市场安装的原始来源，供在途身份匹配与失败重试使用。 */
  readonly installSource?: SkillSource;
  /** 任务可能写入的部署目录所包含的 Agent，覆盖排队到终态。 */
  readonly deploymentAgentKeys?: readonly string[];
  /** 本任务会替换库文件的 Skill，排队到终态期间限制冲突操作。 */
  readonly updatingSkillIds?: readonly string[];
  progress: OperationProgress | null;
  result: unknown;
  error: AppError | null;
  created_at: number;
  updated_at: number;
}

export type OperationOutcome<T = unknown> =
  | { state: "succeeded"; result: T; error: null }
  | { state: "failed"; result: null; error: AppError }
  | { state: "cancelled"; result: null; error: AppError };

/** 成功结果由 run 推导；执行失败和取消均保留结构化错误。 */
export type OperationTerminal<T = unknown> =
  Omit<OperationSnapshot, "state" | "result" | "error"> & OperationOutcome<T>;

/** 任务身份、取消状态和事件入口。 */
export interface OperationTaskContext {
  id: string;
  onEvent: (event: OperationEvent) => void;
  isCancelRequested(): boolean;
}

/** 由任务自行划分提交区间时使用的上下文。 */
export interface OperationContext extends OperationTaskContext {
  /** Runs a section while holding the requested write locks (defaults to the library write lock). */
  runWithWriteLock<T>(section: () => Promise<T>, locks?: WriteLockSet): Promise<T>;
}

/** A finished marketplace install, plus a same-named local copy the app left untouched. */
export interface InstallResult extends InstalledSkill {
  unmanaged_copy?: string | null;
}

export interface LocalSkillInfo {
  state: LocalState;
  path: string;
  current_hash: string | null;
  file_count: number | null;
  total_bytes: number | null;
  metadata: SkillMetadata | null;
  skill_md: string | null;
  skill_md_error: AppError | null;
  inspected_at: number;
}

export interface SkillDetail {
  skill: InstalledSkill;
  local: LocalSkillInfo;
}

/** One Skill's SKILL.md description, as the library lists show it. */
export interface SkillDescription {
  skill_id: string;
  /** Null when the Skill has no readable SKILL.md or no valid frontmatter. */
  description: string | null;
}

export interface BatchItemFailure {
  id: string;
  error: AppError;
}

export interface DeleteReport {
  deleted: DeletedItem[];
  failed: BatchItemFailure[];
  cancelled: boolean;
}

export interface UpdateCheckItem {
  id: string;
  display_name: string;
  update_state: UpdateState;
  remote_revision: string | null;
  checked_at: number;
}

export interface CheckUpdatesReport {
  checked: UpdateCheckItem[];
  failed: BatchItemFailure[];
  cancelled: boolean;
}

export interface ProxyPatch {
  mode?: ProxyMode;
  custom_url?: string;
}

export interface GithubMirrorPatch {
  enabled?: boolean;
  url?: string;
}

export interface SettingsPatch {
  language?: Language;
  theme?: Theme;
  proxy?: ProxyPatch;
  github_mirror?: GithubMirrorPatch;
  show_market_avatars?: boolean;
  hidden_agents?: string[];
  agent_order?: string[];
  deploy_mode?: DeployMode;
  auto_check_updates?: boolean;
  update_check_interval_hours?: number;
  project_history?: string[];
}

export interface MarketplaceSkill {
  id: string;
  skill_id: string;
  name: string;
  source: string;
  installs: number;
  lineage: SkillSource;
}

export interface SkillPreview {
  source: SkillSource;
  relative_root: string;
  name: string;
  description: string;
  skill_md: string;
  revision: string | null;
  digest: string | null;
}

/** Where a candidate for import was found. */
export type ImportCandidateOrigin = {
  kind: "folder" | "zip" | "agent";
  source_id: string;
  label: string;
};

/** One skill a discovery found, before the user picks it for import. */
export interface ImportCandidate {
  /** 当前发现会话中的候选标识。 */
  id: string;
  name: string;
  description: string | null;
  origin: ImportCandidateOrigin;
  /** 文件夹绝对路径，或带包内位置的 ZIP 压缩包路径。 */
  path: string;
}

export interface LocalReimportChange extends LocalReimportConfirmation {
  candidate_id: string;
  display_name: string;
}

export type LocalImportSourceStatus = "ready" | "empty" | "invalid" | "failed";

export interface LocalImportSource {
  id: string;
  path: string;
  kind: "folder" | "zip" | "agent";
  status: LocalImportSourceStatus;
  candidate_count: number;
}

export interface LocalDiscovery {
  candidates: ImportCandidate[];
  sources: LocalImportSource[];
  issues: { path: string; error: AppError }[];
}

export type ImportStatus = "added" | "existing" | "updated" | "failed" | "cancelled";

export interface LocalImportItem {
  candidate_id: string;
  name: string;
  path: string;
  status: ImportStatus;
  skill: InstalledSkill | null;
  error: AppError | null;
  unmanaged_copy?: string | null;
  copy_failures?: CopySyncFailure[];
}

export interface LocalImportReport {
  items: LocalImportItem[];
}

export interface UrlCandidate {
  id: string;
  name: string;
  description: string;
  path: string;
  source: SkillSource;
  existing: InstalledSkill | null;
}

export interface UrlDiscovery {
  session_id: string;
  repository: string;
  git_ref: string;
  revision: string;
  candidates: UrlCandidate[];
  issues: { path: string; error: AppError }[];
}

/** One built-in or custom Agent with detection and navigation display state. */
export interface AgentSummary {
  key: string;
  display_name: string;
  /** A user-configured Agent, with editable name and directories. */
  is_custom: boolean;
  detected: boolean;
  visible: boolean;
  /** The Agent's own directory, where its installation is detected. */
  main_path: string;
  /** The user-level Skills directory this app scans and deploys to. */
  skills_path: string;
  /** The project Skills directory its deployments resolve to; null when none can be derived. */
  project_skills_relative: string | null;
  path_exists: boolean;
}

export type AgentEntryKind =
  | "skill"
  | "library_link"
  | "external_link"
  | "dangling_link"
  | "file"
  | "error";

/** Where a managed Skill came from: the skills.sh marketplace or an import. */
export type AgentManagedSource = "skills_sh" | "import";

export type DeploymentAnomaly = "deployment_missing" | "entry_differs" | "skill_files_missing" | "unreadable";

export interface AgentDirectoryEntry {
  name: string;
  path: string;
  kind: AgentEntryKind;
  managed: boolean;
  anomaly?: DeploymentAnomaly;
  /** A SKILL.md can be read when the user explicitly previews this entry. */
  previewable: boolean;
  managed_source?: AgentManagedSource;
  skill_id?: string;
  display_name?: string;
  /** The manifest's description, read during the scan. */
  description?: string;
  detail?: string;
}

/** The SKILL.md of one Agent directory entry, read only on an explicit preview. */
export interface AgentSkillPreview {
  path: string;
  name: string;
  description: string;
  skill_md: string;
}

export interface AgentScanIssue {
  path: string;
  message: string;
}

export interface AgentDirectorySnapshot {
  agent_key: string;
  root_path: string;
  exists: boolean;
  entries: AgentDirectoryEntry[];
  issues: AgentScanIssue[];
  error: AppError | null;
  truncated: boolean;
  scanned_at: number;
}

/** Deployed, free, or taken by content the app does not manage. */
export type DeploymentCandidateState = "deployed" | "available" | "blocked";

/** A structured reason a deployment entry cannot be switched on. */
export type DeploymentReason =
  | "name_conflict"
  | "name_taken"
  | "file_conflict"
  | "foreign_link"
  | "dangling_link"
  | "unreadable"
  | "special_file"
  | "skill_missing"
  | "paused";

/** One library Skill as the Agent's deployment drawer shows it. */
export interface DeploymentCandidate {
  skill_id: string;
  display_name: string;
  state: DeploymentCandidateState;
  /** How the Skill is deployed now; absent while it is not deployed. */
  mode?: DeployMode;
  reason?: DeploymentReason;
  anomaly?: DeploymentAnomaly;
  /** The path or link target behind a blocked entry. */
  detail?: string;
}

export interface DeploymentDrawer {
  agent_key: string;
  root_path: string;
  candidates: DeploymentCandidate[];
}

export interface DeploymentAgent {
  key: string;
  display_name: string;
}

export interface SkillDeploymentSummary {
  skill_id: string;
  agents: DeploymentAgent[];
}
