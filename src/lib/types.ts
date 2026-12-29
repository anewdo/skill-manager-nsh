import type { WriteLockSet } from "./write-locks";

export type SourceType = "github" | "well_known" | "folder" | "zip";
export type LocalState = "unknown" | "clean" | "modified" | "missing";
export type UpdateState = "unknown" | "up_to_date" | "available" | "check_failed";
export type UpdateConflictPolicy = "reject" | "overwrite";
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
  | "preset_sync";
export type Language = "zh_cn" | "en";
export type Theme = "light" | "dark" | "system";
export type ProxyMode = "system" | "none" | "custom";
export type LeaderboardKind = "all_time" | "trending" | "hot";

export type ErrorCode =
  | "INVALID_INPUT"
  | "UNSAFE_PATH"
  | "DATABASE"
  | "IO"
  | "NOT_FOUND"
  | "CONFLICT"
  | "NETWORK"
  | "GIT"
  | "INVALID_SKILL"
  | "AMBIGUOUS_SKILL"
  | "LOCAL_MODIFIED"
  | "INVALID_PATH"
  | "PATH_CONFLICT"
  | "CANCELLED"
  | "UNSUPPORTED"
  | "INTERNAL";

export interface AppError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: unknown;
}

export interface OperationProgress {
  phase: string;
  current?: number;
  total?: number;
  bytes?: number;
  bytes_total?: number;
  detail?: string;
  cancellable: boolean;
}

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
  progress: OperationProgress | null;
  result: unknown;
  error: AppError | null;
  created_at: number;
  updated_at: number;
}

/** The names of the operation queue's two serial queues. */
export type OperationQueueName = "transfer" | "maintenance";

/** What a native primitive reports while its operation runs. */
export type OperationEvent =
  | { type: "progress"; progress: OperationProgress }
  | { type: "library-changed" }
  | { type: "deployment-changed" };

/** The identity, cancellation, event and write-lock access of one running operation. */
export interface OperationContext {
  id: string;
  onEvent: (event: OperationEvent) => void;
  isCancelRequested(): boolean;
  /** Runs a section while holding the requested write locks (defaults to the library write lock). */
  runWithWriteLock<T>(section: () => Promise<T>, locks?: WriteLockSet): Promise<T>;
}

export interface SkillSource {
  source_type: SourceType;
  source_key: string;
  marketplace_skill_id?: string;
  repository?: string;
  git_ref?: string;
  subpath?: string;
  url?: string;
  /** 本地导入的规范化绝对路径：文件夹为 Skill 目录，ZIP 为压缩包路径。 */
  path?: string;
  digest?: string;
}

export interface InstalledSkill {
  id: string;
  display_name: string;
  root_relpath: string;
  root_key: string;
  source: SkillSource | null;
  installed_revision: string | null;
  remote_revision: string | null;
  baseline_hash: string | null;
  current_hash: string | null;
  local_state: LocalState;
  update_state: UpdateState;
  update_checked_at: number | null;
  created_at: number;
  updated_at: number;
  last_error: string | null;
}

/** A finished marketplace install, plus a same-named local copy the app left untouched. */
export interface InstallResult extends InstalledSkill {
  unmanaged_copy?: string | null;
}

export interface SkillMetadata {
  name: string;
  description: string;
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

export interface DeletedItem {
  id: string;
  display_name: string;
  /** Present when the record was deleted but leftover files could not be removed. */
  cleanup_warning?: string;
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

/** What a remote GitHub reference resolves to without fetching content. */
export interface GitRemoteTarget {
  url: string;
  reference: string;
  revision: string;
}

/** A fetched Git snapshot held by the native layer until released. */
export interface GitSnapshot {
  id: string;
  reference: string;
  revision: string;
}

/** One Skill tree at one Git revision. */
export interface GitIdentity {
  reference: string;
  root: string;
  revision: string;
  tree: string;
}

/** A Git identity recorded with the Skill lineage and content hash it verified. */
export interface GitVerification {
  source: SkillSource;
  identity: GitIdentity;
  baseline_hash: string | null;
  content_hash: string;
}

/** One resolved Skill root and its Git identity inside a snapshot. */
export interface SnapshotSkill {
  root: string;
  identity: GitIdentity;
}

/** One staged snapshot Skill download held by the native layer until released. */
export interface SnapshotDownload {
  id: string;
  root: string;
  relative_root: string;
  revision: string | null;
  digest: string | null;
}

/** The Skill record and canonical source an update downloads for. */
export interface ValidatedUpdate {
  skill: InstalledSkill;
  source: SkillSource;
}

export interface ProxySettings {
  mode: ProxyMode;
  custom_url: string | null;
}

export interface ProxyPatch {
  mode?: ProxyMode;
  custom_url?: string;
}

/** A prefix proxy in front of GitHub URLs, such as https://gh-proxy.com. */
export interface GithubMirrorSettings {
  enabled: boolean;
  url: string;
}

export interface GithubMirrorPatch {
  enabled?: boolean;
  url?: string;
}

export interface Settings {
  language: Language;
  theme: Theme;
  proxy: ProxySettings;
  github_mirror: GithubMirrorSettings;
  show_market_avatars: boolean;
  hidden_agents: string[];
  /** The user's Agent order; Agents left out follow in their default order. */
  agent_order: string[];
  /** How new deployments are made; existing ones keep the mode they used. */
  deploy_mode: DeployMode;
  /** Whether stale remote Skills are checked silently in the background. */
  auto_check_updates: boolean;
  /** How often each remote Skill is checked, in hours. */
  update_check_interval_hours: number;
  /** Project roots the user has chosen in the Workspace page; most recent first. */
  project_history: string[];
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

/** A remote Skill download held by the native layer until released. */
export interface DownloadedSource {
  id: string;
  source: SkillSource;
  root: string;
  relative_root: string;
  revision: string | null;
  digest: string | null;
}

export type ConnectivityTarget = "github" | "skills_sh";

export interface ConnectivityCheck {
  target: ConnectivityTarget;
  ok: boolean;
  latency_ms: number;
  error: string | null;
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

export interface CopySyncFailure {
  path: string;
  message: string;
}

export interface UpdateOutcome {
  skill: InstalledSkill;
  copy_failures: CopySyncFailure[];
}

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

export interface CommitOutcome {
  skill: InstalledSkill;
  reused: boolean;
  updated: boolean;
  unmanaged_copy: string | null;
  copy_failures: CopySyncFailure[];
}

export interface StagedSkill {
  id: string;
  relative_root: string;
}

export interface ResolvedLocalPath {
  path: string;
  kind: "folder" | "zip";
}

export interface ScannedCandidate {
  root: string;
  relative_root: string;
  metadata: SkillMetadata;
}

export interface SkillScanIssue {
  relative_root: string;
  error: AppError;
}

export interface SkillScanResult {
  candidates: ScannedCandidate[];
  issues: SkillScanIssue[];
}

export interface ExtractedArchive {
  changed: boolean;
  id: string | null;
  root: string | null;
  digest: string | null;
}

export interface SnapshotCandidate {
  path: string;
  metadata: SkillMetadata | null;
}

export interface UrlSnapshotDiscovery {
  id: string;
  repository: string;
  git_ref: string;
  revision: string;
  candidates: SnapshotCandidate[];
}

export interface UrlRootValidation {
  root: string;
  error: AppError | null;
}

export interface TakeoverOrigin {
  agent_key: string;
  home: string;
  agent_root: string;
  source_root: string;
  source_dir_name: string;
}

export type DeployMode = "link" | "copy";

/** Which workspace a deployment targets: the user's home or one project directory. */
export type DeployScope = "global" | "project";

/** The scope of a deployment or Preset write; a project scope carries its root. */
export type DeploymentScope =
  | { scope: "global" }
  | { scope: "project"; project_root: string };

/** A built-in Agent adapter from the native registry. */
export interface AgentAdapter {
  key: string;
  display_name: string;
  skills_dir: string;
  detection_dir: string;
  project_skills_dir: string;
}

/** What the native layer observes about one path without following links. */
export interface PathInfo {
  exists: boolean;
  is_link: boolean;
  is_dir: boolean;
  is_file: boolean;
  size: number | null;
  link_target: string | null;
  canonical: string | null;
  dangling: boolean;
  target_exists: boolean;
  target_is_dir: boolean;
  target_is_file: boolean;
  target_size: number | null;
  /** `stat` (following links) failed with an error other than NotFound. */
  target_error: string | null;
  error: string | null;
  link_error: string | null;
  canonical_error: string | null;
}

/** One entry of a scanned directory with its path info and SKILL.md metadata. */
export interface ScannedDirectoryEntry {
  name: string;
  path: string;
  info: PathInfo;
  metadata: SkillMetadata | null;
}

/** A directory snapshot with its root info and bounded entry list. */
export interface DirectoryScan {
  root: PathInfo;
  entries: ScannedDirectoryEntry[];
  /** True when the directory holds more than the requested entry limit. */
  truncated: boolean;
}

/** A directory tree's content identity and size. */
export interface ContentSummary {
  hash: string;
  file_count: number;
  total_bytes: number;
}

/** One Skill and Agent pair recorded as deployed. */
export interface SkillDeploymentPair {
  skill_id: string;
  agent_key: string;
}

/** Unfinished deployment state for one Agent. */
export interface PendingInspection {
  paused: boolean;
  notes: string[];
}

/** One deployment record rooted at an Agent's Skills directory. */
export interface AgentDeploymentRecord {
  skill_id: string;
  dir_name: string;
  dir_key: string;
  mode: DeployMode;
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
  /** An unfinished deployment left a site the app cannot judge. */
  deploy_paused: boolean;
  /** What those unfinished deployments left, for the Agent's page. */
  deploy_notes: string[];
}

/** A site released from an Agent's old directory that could not be removed. */
export interface ReleaseFailure {
  skill_id: string;
  path: string;
  message: string;
}

/** A stored custom Agent with the project Skills path its deployments use. */
export interface AgentRecord {
  key: string;
  display_name: string;
  global_skills_path: string;
  /** The configured project Skills path, before derivation from the global path. */
  project_skills_path: string | null;
  /** The effective project Skills relative path. */
  project_skills_relative: string | null;
}

/** An updated custom Agent, plus cleanups left for the user. */
export interface AgentUpdateResult {
  agent: AgentRecord;
  warnings: ReleaseFailure[];
}

/** A deleted custom Agent, plus cleanups left for the user. */
export interface AgentDeleteResult {
  warnings: ReleaseFailure[];
}

/** A custom Agent as the form creates it. */
export interface AgentDraft {
  display_name: string;
  global_skills_path: string;
  project_skills_path: string | null;
}

/** A custom Agent's changes; an omitted field stays, null clears the project path. */
export interface AgentPatch {
  display_name?: string;
  global_skills_path?: string;
  project_skills_path?: string | null;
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

export interface AgentDirectoryEntry {
  name: string;
  path: string;
  kind: AgentEntryKind;
  managed: boolean;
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
  /** The path or link target behind a blocked entry. */
  detail?: string;
}

export interface DeploymentDrawer {
  agent_key: string;
  root_path: string;
  /** The Agent keeps a leftover site the app cannot judge; writes stay closed. */
  paused: boolean;
  notes: string[];
  candidates: DeploymentCandidate[];
}

export interface DeploymentOutcome {
  agent_key: string;
  skill_id: string;
  enabled: boolean;
  mode?: DeployMode;
  /** False when the entry was already in the requested state. */
  changed: boolean;
  /** A change that committed, followed by a cleanup that did not. */
  warning?: string;
  warning_path?: string;
}

export interface DeploymentAgent {
  key: string;
  display_name: string;
}

export interface SkillDeploymentSummary {
  skill_id: string;
  agents: DeploymentAgent[];
}

/** One Deploy Target a Preset is switched on for. */
export interface PresetTarget {
  id: string;
  scope: DeployScope;
  root_path: string;
  project_root: string | null;
  agent_keys: string[];
}

/** One Preset with its members and the Deploy Targets it is switched on for. */
export interface Preset {
  id: string;
  name: string;
  skill_ids: string[];
  enabled_targets: PresetTarget[];
  created_at: number;
  updated_at: number;
}

/** One Skill a Preset sync could not deploy or retract. */
export interface PresetSkillFailure {
  agent_key: string;
  skill_id: string;
  skill_name: string;
  error: AppError;
}

export interface PresetSyncOutcome {
  preset_id: string;
  skill_id: string;
  included: boolean;
  member_changed: boolean;
  changed: number;
  skipped: number;
  failures: PresetSkillFailure[];
}

export interface PresetDeploymentOutcome {
  preset_id: string;
  agent_key: string;
  enabled: boolean;
  changed: number;
  skipped: number;
  failures: PresetSkillFailure[];
}
