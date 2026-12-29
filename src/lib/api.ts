import { randomUUID } from "crypto";
import {
  AgentsNative,
  AppNative,
  DialogNative,
  FsNative,
  GitNative,
  HttpNative,
  LibraryNative,
  PresetsNative,
  SourcesNative,
  StoreNative,
  TasksNative,
} from "skills-manager-nsh-native";
import type {
  AgentAdapter,
  AgentDeleteResult,
  AgentDeploymentRecord,
  AgentDraft,
  AgentPatch,
  AgentRecord,
  AgentUpdateResult,
  CommitOutcome,
  ConnectivityCheck,
  ContentSummary,
  DeletedItem,
  DeploymentOutcome,
  DirectoryScan,
  DownloadedSource,
  DeployMode,
  ExtractedArchive,
  GitRemoteTarget,
  GitSnapshot,
  GitVerification,
  InstalledSkill,
  OperationEvent,
  LocalState,
  OperationProgress,
  PathInfo,
  PendingInspection,
  Preset,
  PresetDeploymentOutcome,
  PresetSyncOutcome,
  DeploymentScope,
  ResolvedLocalPath,
  Settings,
  SkillDeploymentPair,
  SkillScanResult,
  SkillSource,
  SkillMetadata,
  SnapshotDownload,
  SnapshotSkill,
  StagedSkill,
  TakeoverOrigin,
  UpdateConflictPolicy,
  UpdateOutcome,
  ValidatedUpdate,
  UpdateState,
  UrlRootValidation,
  UrlSnapshotDiscovery,
} from "./types";

type OperationEventCallback = (event: OperationEvent) => void;

/** Adapts the app's typed operation event handler to the generated native callback signature. */
function nativeEventCallback(onEvent: OperationEventCallback): (value: unknown) => void {
  return (value) => onEvent(value as OperationEvent);
}

/** Fetches a URL with the app's proxy settings and returns its UTF-8 body. */
export async function httpRequest(
  url: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<string> {
  return await HttpNative.request(url, timeoutMs, maxBytes);
}

/** Registers the cancellation token shared by a TSX operation task's native primitives. */
export async function registerTask(id: string): Promise<void> {
  await TasksNative.register(id);
}

/** Unregisters an operation task's cancellation token. */
export async function unregisterTask(id: string): Promise<void> {
  await TasksNative.unregister(id);
}

/** Cancels every active operation task and releases all temporary native artifacts. */
export async function shutdownTasks(): Promise<void> {
  await TasksNative.shutdown();
}

/** Opens the local import picker; null means the user cancelled. */
export async function chooseLocalPaths(kind: "folder" | "zip"): Promise<string[] | null> {
  return await DialogNative.choosePaths(kind) as string[] | null;
}

/** Resolves a dropped path or file URL into a canonical folder or ZIP path. */
export async function resolveLocalPath(input: string): Promise<ResolvedLocalPath> {
  return await FsNative.resolveLocalPath(input) as ResolvedLocalPath;
}

/** Snapshots one directory with entry path info and SKILL.md metadata. */
export async function scanSkillDirectory(
  path: string,
  maxEntries: number,
): Promise<DirectoryScan> {
  return await FsNative.scanSkillDirectory(path, maxEntries) as DirectoryScan;
}

/** Scans one real directory tree for SKILL.md candidates and metadata issues. */
export async function scanSkillCandidates(root: string): Promise<SkillScanResult> {
  return await FsNative.scanSkillCandidates(root) as SkillScanResult;
}

/** Extracts a ZIP archive into a temporary native handle unless its digest matches. */
export async function extractZip(
  path: string,
  oldDigest: string | null,
): Promise<ExtractedArchive> {
  return await FsNative.extractZip(path, oldDigest) as ExtractedArchive;
}

/** Stages a local candidate into a native handle for atomic commit. */
export async function stageLocalSkill(
  sourceRoot: string,
  metadata: SkillMetadata,
  taskId: string,
): Promise<StagedSkill> {
  return await FsNative.stageSkill(sourceRoot, metadata, taskId) as StagedSkill;
}

/** Releases one staged skill handle. */
export async function releaseStagedSkill(id: string): Promise<void> {
  await FsNative.releaseStagedSkill(id);
}

/** Releases one extracted ZIP archive handle. */
export async function releaseArchive(id: string): Promise<void> {
  await FsNative.releaseArchive(id);
}

/** Validates a stored source and returns its canonical form. */
export async function canonicalizeSource(source: SkillSource): Promise<SkillSource> {
  return await SourcesNative.canonicalize(source) as SkillSource;
}

/** Canonicalizes an install source and rejects duplicate lineage before download. */
export async function validateInstallSource(
  source: SkillSource,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<SkillSource> {
  return await LibraryNative.validateInstallSource(source, taskId, nativeEventCallback(onEvent)) as SkillSource;
}

/** Commits one staged skill into the library under the write lock. */
export async function commitPrepared(
  handleId: string,
  source: SkillSource | null,
  progress: OperationProgress,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<CommitOutcome> {
  return await LibraryNative.commitPrepared(
    handleId,
    source,
    progress,
    taskId,
    nativeEventCallback(onEvent),
  ) as CommitOutcome;
}

/** Takes over one staged Agent candidate into the library atomically. */
export async function commitTakeover(
  handleId: string,
  origin: TakeoverOrigin,
  progress: OperationProgress,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<CommitOutcome> {
  return await LibraryNative.commitTakeover(
    handleId,
    origin,
    progress,
    taskId,
    nativeEventCallback(onEvent),
  ) as CommitOutcome;
}

export async function renameSkill(
  id: string,
  newName: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<InstalledSkill> {
  return await LibraryNative.renameSkill(id, newName, taskId, nativeEventCallback(onEvent)) as InstalledSkill;
}

/** Deletes one Skill atomically, retracting deployments first when needed. */
export async function deleteSkill(
  id: string,
  confirmModified: boolean,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<DeletedItem> {
  return await LibraryNative.deleteSkill(
    id,
    confirmModified,
    taskId,
    nativeEventCallback(onEvent),
  ) as DeletedItem;
}

/** Checks local update preconditions and returns the canonical source to download. */
export async function validateUpdate(
  id: string,
  conflictPolicy: UpdateConflictPolicy,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<ValidatedUpdate> {
  return await LibraryNative.validateUpdate(
    id,
    conflictPolicy,
    taskId,
    nativeEventCallback(onEvent),
  ) as ValidatedUpdate;
}

/** Replaces one Skill's files and record with a staged download under the write lock. */
export async function commitUpdate(
  handleId: string,
  id: string,
  expectedRootRelpath: string,
  conflictPolicy: UpdateConflictPolicy,
  progress: OperationProgress,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<UpdateOutcome> {
  return await LibraryNative.commitUpdate(
    handleId,
    id,
    expectedRootRelpath,
    conflictPolicy,
    progress,
    taskId,
    nativeEventCallback(onEvent),
  ) as UpdateOutcome;
}

/** Fetches a GitHub URL snapshot and keeps it alive for one import session. */
export async function discoverUrlSnapshot(
  input: string,
  taskId: string,
): Promise<UrlSnapshotDiscovery> {
  return await GitNative.discover(input, taskId) as UrlSnapshotDiscovery;
}

/** Validates selected roots against the fetched snapshot tree. */
export async function validateUrlRoots(
  snapshotId: string,
  roots: string[],
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<UrlRootValidation[]> {
  return await GitNative.validateRoots(snapshotId, roots, taskId, nativeEventCallback(onEvent)) as UrlRootValidation[];
}

/** Materializes selected snapshot paths in the shared checkout. */
export async function materializeUrlRoots(
  snapshotId: string,
  roots: string[],
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<void> {
  await GitNative.materialize(snapshotId, roots, taskId, nativeEventCallback(onEvent));
}

/** Stages one snapshot path with its revision and Git identity attached. */
export async function stageUrlSkill(
  snapshotId: string,
  root: string,
  metadata: SkillMetadata,
  taskId: string,
): Promise<StagedSkill> {
  return await GitNative.stageSkill(snapshotId, root, metadata, taskId) as StagedSkill;
}

/** Resolves the remote reference and revision of a GitHub source URL. */
export async function resolveGitTarget(
  url: string,
  gitRef: string | null,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<GitRemoteTarget> {
  return await GitNative.resolveTarget(
    url,
    gitRef,
    taskId,
    nativeEventCallback(onEvent),
  ) as GitRemoteTarget;
}

/** Fetches one remote revision as a snapshot and keeps its checkout alive. */
export async function fetchGitSnapshot(
  url: string,
  reference: string,
  revision: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<GitSnapshot> {
  return await GitNative.fetchSnapshot(
    url,
    reference,
    revision,
    taskId,
    nativeEventCallback(onEvent),
  ) as GitSnapshot;
}

/** Resolves one snapshot Skill root and its Git identity. */
export async function inspectSnapshotSkill(
  snapshotId: string,
  source: SkillSource,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<SnapshotSkill> {
  return await GitNative.inspectSnapshotSkill(
    snapshotId,
    source,
    taskId,
    nativeEventCallback(onEvent),
  ) as SnapshotSkill;
}

/** Downloads one resolved snapshot Skill into a staged handle. */
export async function stageSnapshotSkill(
  snapshotId: string,
  root: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<SnapshotDownload> {
  return await GitNative.stageSnapshotSkill(
    snapshotId,
    root,
    taskId,
    nativeEventCallback(onEvent),
  ) as SnapshotDownload;
}

/** Releases one snapshot download handle and its temporary directory. */
export async function releaseSnapshotDownload(id: string): Promise<void> {
  await GitNative.releaseSnapshotDownload(id);
}

/** Releases one snapshot handle and its checkout directory. */
export async function releaseGitSnapshot(snapshotId: string): Promise<void> {
  await GitNative.releaseGitSnapshot(snapshotId);
}

/** Downloads a remote Skill source for an operation task and keeps its files until released. */
export async function downloadSource(
  source: SkillSource,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<DownloadedSource> {
  return await SourcesNative.download(source, taskId, nativeEventCallback(onEvent)) as DownloadedSource;
}

/** Downloads a remote Skill source outside any operation queue, for previews. */
export async function downloadTransientSource(
  source: SkillSource,
): Promise<DownloadedSource> {
  const taskId = `download-${randomUUID()}`;
  await TasksNative.register(taskId);
  try {
    return await SourcesNative.download(source, taskId, () => {}) as DownloadedSource;
  } finally {
    try {
      await TasksNative.unregister(taskId);
    } catch {
      // Unregistering the transient task's cancellation token never changes the download result.
    }
  }
}

/** Releases a downloaded Skill and removes its temporary files. */
export async function releaseDownloadedSource(id: string): Promise<void> {
  await SourcesNative.releaseDownloadedSource(id);
}

/** Inspects paths without following links, including Windows junction detection. */
export async function inspectPaths(paths: string[]): Promise<PathInfo[]> {
  return await FsNative.inspectPaths(paths) as PathInfo[];
}

/** Reads a UTF-8 text file within a byte limit. */
export async function readTextFile(path: string, maxBytes: number): Promise<string> {
  return await FsNative.readTextFile(path, maxBytes);
}

/** Computes a directory tree's content hash, file count and total bytes. */
export async function contentSummary(path: string): Promise<ContentSummary> {
  return await FsNative.contentSummary(path) as ContentSummary;
}

/** Returns every Skill record in listing order. */
export async function storeSkills(): Promise<InstalledSkill[]> {
  return await StoreNative.skills() as InstalledSkill[];
}

/** Reads one Skill record, or null when it does not exist. */
export async function storeSkill(id: string): Promise<InstalledSkill | null> {
  return await StoreNative.skill(id) as InstalledSkill | null;
}

/** Updates one Skill's observed local state and returns its record. */
export async function updateSkillLocalState(
  id: string,
  currentHash: string | null,
  localState: LocalState,
  updatedAt: number,
): Promise<InstalledSkill> {
  return await StoreNative.updateSkillLocalState(
    id,
    currentHash,
    localState,
    updatedAt,
  ) as InstalledSkill;
}

/** Reads one Skill's stored Git verification, or null when none exists. */
export async function gitVerification(id: string): Promise<GitVerification | null> {
  return await StoreNative.gitVerification(id) as GitVerification | null;
}

/** Records one update check result when the Skill still has the expected lineage. */
export async function updateUpdateCheck(
  id: string,
  expectedBaselineHash: string | null,
  expectedSourceKey: string | null,
  remoteRevision: string | null,
  updateState: UpdateState,
  checkedAt: number,
  lastError: string | null,
  verification: GitVerification | null,
): Promise<boolean> {
  return (await StoreNative.updateUpdateCheck(
    id,
    { baseline_hash: expectedBaselineHash, source_key: expectedSourceKey },
    remoteRevision,
    updateState,
    checkedAt,
    lastError,
    verification,
  )) as boolean;
}

/** Returns every Skill and Agent pair recorded as deployed. */
export async function deploymentPairs(): Promise<SkillDeploymentPair[]> {
  return await StoreNative.deploymentPairs() as SkillDeploymentPair[];
}

export async function agentRecords(): Promise<AgentRecord[]> {
  return await StoreNative.agentRecords() as AgentRecord[];
}

export async function deploymentsForRoot(root: string): Promise<AgentDeploymentRecord[]> {
  return await StoreNative.deploymentsForRoot(root) as AgentDeploymentRecord[];
}

export async function getSettings(): Promise<Settings> {
  return await StoreNative.getSettings() as Settings;
}

export async function saveSettings(settings: Settings): Promise<Settings> {
  return await StoreNative.saveSettings(settings) as Settings;
}

export async function agentAdapters(): Promise<AgentAdapter[]> {
  return await AgentsNative.adapters() as AgentAdapter[];
}

export async function inspectPending(
  agentKeys: string[],
): Promise<Record<string, PendingInspection>> {
  return await AgentsNative.inspectPending(agentKeys) as Record<string, PendingInspection>;
}

/** Opens the platform directory picker; null means the user cancelled. */
export async function chooseDirectory(): Promise<string | null> {
  return await AgentsNative.chooseDirectory() as string | null;
}

export async function createAgent(draft: AgentDraft): Promise<AgentRecord> {
  return await AgentsNative.create(draft) as AgentRecord;
}

export async function updateAgent(
  agentKey: string,
  patch: AgentPatch,
): Promise<AgentUpdateResult> {
  return await AgentsNative.update(agentKey, patch) as AgentUpdateResult;
}

export async function deleteAgent(agentKey: string): Promise<AgentDeleteResult> {
  return await AgentsNative.delete(agentKey) as AgentDeleteResult;
}

/** Requests cancellation of a queued or running operation task. */
export function cancelTask(id: string): void {
  AppNative.cancelTask(id);
}

export async function setSkillDeployment(
  agentKey: string,
  skillId: string,
  enabled: boolean,
  mode: DeployMode,
  scope: DeploymentScope,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<DeploymentOutcome> {
  return await AppNative.setSkillDeployment(
    agentKey,
    skillId,
    enabled,
    mode,
    scope,
    taskId,
    nativeEventCallback(onEvent),
  ) as DeploymentOutcome;
}

export async function testConnectivity(): Promise<ConnectivityCheck[]> {
  return await HttpNative.testConnectivity() as ConnectivityCheck[];
}

export async function dataDirectory(): Promise<string> {
  return await AppNative.dataDirectory() as string;
}

export async function listPresets(): Promise<Preset[]> {
  return await PresetsNative.list() as Preset[];
}

export async function createPreset(name: string): Promise<Preset> {
  return await PresetsNative.create(name) as Preset;
}

export async function renamePreset(id: string, name: string): Promise<Preset> {
  return await PresetsNative.rename(id, name) as Preset;
}

export async function deletePreset(id: string): Promise<void> {
  await PresetsNative.delete(id);
}

export async function setPresetSkill(
  presetId: string,
  skillId: string,
  included: boolean,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<PresetSyncOutcome> {
  return await PresetsNative.setPresetSkill(
    presetId,
    skillId,
    included,
    taskId,
    nativeEventCallback(onEvent),
  ) as PresetSyncOutcome;
}

export async function setPresetDeployment(
  agentKey: string,
  presetId: string,
  enabled: boolean,
  scope: DeploymentScope,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<PresetDeploymentOutcome> {
  return await PresetsNative.setPresetDeployment(
    agentKey,
    presetId,
    enabled,
    scope,
    taskId,
    nativeEventCallback(onEvent),
  ) as PresetDeploymentOutcome;
}
