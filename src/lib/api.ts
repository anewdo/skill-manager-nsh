import { randomUUID } from "crypto";
import {
  AgentsNative,
  AppNative,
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
  DeploymentScope,
  DeployMode,
  DirectoryScan,
  DownloadedSource,
  ExtractedArchive,
  GitRemoteTarget,
  GitSnapshot,
  GitVerification,
  InstalledSkill,
  LocalState,
  OperationEvent,
  PathInfo,
  PendingInspection,
  Preset,
  PresetDeploymentOutcome,
  PresetSyncOutcome,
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

/** Fetches a URL with the app's proxy settings and returns its UTF-8 body. */
export async function httpRequest(
  url: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<string> {
  return await HttpNative.request(url, timeoutMs, maxBytes);
}

/** Registers the cancellation token shared by a TSX operation task's native primitives. */
export function registerTask(id: string): void {
  TasksNative.register(id);
}

/** Unregisters an operation task's cancellation token. */
export function unregisterTask(id: string): void {
  TasksNative.unregister(id);
}

/** Cancels every active operation task and releases all temporary native artifacts. */
export async function shutdownTasks(): Promise<void> {
  await TasksNative.shutdown();
}

/** Resolves a dropped path or file URL into a canonical folder or ZIP path. */
export async function resolveLocalPath(input: string): Promise<ResolvedLocalPath> {
  return await FsNative.resolveLocalPath(input);
}

/** Snapshots one directory with entry path info and SKILL.md metadata. */
export async function scanSkillDirectory(
  path: string,
  maxEntries: number,
): Promise<DirectoryScan> {
  return await FsNative.scanSkillDirectory(path, maxEntries);
}

/** Scans one real directory tree for SKILL.md candidates and metadata issues. */
export async function scanSkillCandidates(root: string): Promise<SkillScanResult> {
  return await FsNative.scanSkillCandidates(root);
}

/** Extracts a ZIP archive into a temporary native handle unless its digest matches. */
export async function extractZip(
  path: string,
  oldDigest: string | null,
): Promise<ExtractedArchive> {
  return await FsNative.extractZip(path, oldDigest);
}

/** Stages a local candidate into a native handle for atomic commit. */
export async function stageLocalSkill(
  sourceRoot: string,
  metadata: SkillMetadata,
  taskId: string,
): Promise<StagedSkill> {
  return await FsNative.stageSkill(sourceRoot, metadata, taskId);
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
  return await SourcesNative.canonicalize(source);
}

/** Canonicalizes an install source and rejects duplicate lineage before download. */
export async function validateInstallSource(
  source: SkillSource,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<SkillSource> {
  return await LibraryNative.validateInstallSource(source, taskId, onEvent);
}

/** Commits one staged skill into the library under the write lock. */
export async function commitPrepared(
  handleId: string,
  source: SkillSource | null,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<CommitOutcome> {
  return await LibraryNative.commitPrepared(handleId, source, taskId, onEvent);
}

/** Takes over one staged Agent candidate into the library atomically. */
export async function commitTakeover(
  handleId: string,
  origin: TakeoverOrigin,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<CommitOutcome> {
  return await LibraryNative.commitTakeover(handleId, origin, taskId, onEvent);
}

export async function renameSkill(
  id: string,
  newName: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<InstalledSkill> {
  return await LibraryNative.renameSkill(id, newName, taskId, onEvent);
}

/** Deletes one Skill atomically, retracting deployments first when needed. */
export async function deleteSkill(
  id: string,
  confirmModified: boolean,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<DeletedItem> {
  return await LibraryNative.deleteSkill(id, confirmModified, taskId, onEvent);
}

/** Checks local update preconditions and returns the canonical source to download. */
export async function validateUpdate(
  id: string,
  conflictPolicy: UpdateConflictPolicy,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<ValidatedUpdate> {
  return await LibraryNative.validateUpdate(id, conflictPolicy, taskId, onEvent);
}

/** Replaces one Skill's files and record with a staged download under the write lock. */
export async function commitUpdate(
  handleId: string,
  id: string,
  expectedRootRelpath: string,
  conflictPolicy: UpdateConflictPolicy,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<UpdateOutcome> {
  return await LibraryNative.commitUpdate(
    handleId,
    id,
    expectedRootRelpath,
    conflictPolicy,
    taskId,
    onEvent,
  );
}

/** Fetches a GitHub URL snapshot and keeps it alive for one import session. */
export async function discoverUrlSnapshot(
  input: string,
  taskId: string,
): Promise<UrlSnapshotDiscovery> {
  return await GitNative.discover(input, taskId);
}

/** Validates selected roots against the fetched snapshot tree. */
export async function validateUrlRoots(
  snapshotId: string,
  roots: string[],
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<UrlRootValidation[]> {
  return await GitNative.validateRoots(snapshotId, roots, taskId, onEvent);
}

/** Materializes selected snapshot paths in the shared checkout. */
export async function materializeUrlRoots(
  snapshotId: string,
  roots: string[],
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<void> {
  await GitNative.materialize(snapshotId, roots, taskId, onEvent);
}

/** Stages one snapshot path with its revision and Git identity attached. */
export async function stageUrlSkill(
  snapshotId: string,
  root: string,
  metadata: SkillMetadata,
  taskId: string,
): Promise<StagedSkill> {
  return await GitNative.stageSkill(snapshotId, root, metadata, taskId);
}

/** Resolves the remote reference and revision of a GitHub source URL. */
export async function resolveGitTarget(
  url: string,
  gitRef: string | null,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<GitRemoteTarget> {
  return await GitNative.resolveTarget(url, gitRef, taskId, onEvent);
}

/** Fetches one remote revision as a snapshot and keeps its checkout alive. */
export async function fetchGitSnapshot(
  url: string,
  reference: string,
  revision: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<GitSnapshot> {
  return await GitNative.fetchSnapshot(url, reference, revision, taskId, onEvent);
}

/** Resolves one snapshot Skill root and its Git identity. */
export async function inspectSnapshotSkill(
  snapshotId: string,
  source: SkillSource,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<SnapshotSkill> {
  return await GitNative.inspectSnapshotSkill(snapshotId, source, taskId, onEvent);
}

/** Downloads one resolved snapshot Skill into a staged handle. */
export async function stageSnapshotSkill(
  snapshotId: string,
  root: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<SnapshotDownload> {
  return await GitNative.stageSnapshotSkill(snapshotId, root, taskId, onEvent);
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
  return await SourcesNative.download(source, taskId, onEvent);
}

/** Downloads a remote Skill source outside any operation queue, for previews. */
export async function downloadTransientSource(
  source: SkillSource,
): Promise<DownloadedSource> {
  const taskId = `download-${randomUUID()}`;
  TasksNative.register(taskId);
  try {
    return await SourcesNative.download(source, taskId, () => {});
  } finally {
    try {
      TasksNative.unregister(taskId);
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
  return await FsNative.inspectPaths(paths);
}

/** Reads an external UTF-8 text file with one bounded native read; null when missing. */
export async function readLimitedTextFile(path: string, maxBytes: number): Promise<string | null> {
  return await FsNative.readLimitedTextFile(path, maxBytes);
}

/** Computes a directory tree's content hash, file count and total bytes. */
export async function contentSummary(path: string): Promise<ContentSummary> {
  return await FsNative.contentSummary(path);
}

/** Returns every Skill record in listing order. */
export async function storeSkills(): Promise<InstalledSkill[]> {
  return await StoreNative.skills();
}

/** Reads one Skill record, or null when it does not exist. */
export async function storeSkill(id: string): Promise<InstalledSkill | null> {
  return await StoreNative.skill(id);
}

/** Updates one Skill's observed local state and returns its record. */
export async function updateSkillLocalState(
  id: string,
  currentHash: string | null,
  localState: LocalState,
  updatedAt: number,
): Promise<InstalledSkill> {
  return await StoreNative.updateSkillLocalState(id, currentHash, localState, updatedAt);
}

/** Reads one Skill's stored Git verification, or null when none exists. */
export async function gitVerification(id: string): Promise<GitVerification | null> {
  return await StoreNative.gitVerification(id);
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
  return await StoreNative.updateUpdateCheck(
    id,
    { baselineHash: expectedBaselineHash, sourceKey: expectedSourceKey },
    remoteRevision,
    updateState,
    checkedAt,
    lastError,
    verification,
  );
}

/** Returns every Skill and Agent pair recorded as deployed. */
export async function deploymentPairs(): Promise<SkillDeploymentPair[]> {
  return await StoreNative.deploymentPairs();
}

export async function agentRecords(): Promise<AgentRecord[]> {
  return await StoreNative.agentRecords();
}

export async function deploymentsForRoot(root: string): Promise<AgentDeploymentRecord[]> {
  return await StoreNative.deploymentsForRoot(root);
}

export async function getSettings(): Promise<Settings> {
  return await StoreNative.getSettings();
}

export async function saveSettings(settings: Settings): Promise<Settings> {
  return await StoreNative.saveSettings(settings);
}

export function agentAdapters(): AgentAdapter[] {
  return AgentsNative.adapters();
}

export async function inspectPending(
  agentKeys: string[],
): Promise<Record<string, PendingInspection>> {
  return await AgentsNative.inspectPending(agentKeys);
}

export async function createAgent(draft: AgentDraft): Promise<AgentRecord> {
  return await AgentsNative.create(draft);
}

export async function updateAgent(
  agentKey: string,
  patch: AgentPatch,
): Promise<AgentUpdateResult> {
  return await AgentsNative.update(agentKey, patch, patch.projectSkillsPath === null);
}

export async function deleteAgent(agentKey: string): Promise<AgentDeleteResult> {
  return await AgentsNative.delete(agentKey);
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
    onEvent,
  );
}

export async function testConnectivity(): Promise<ConnectivityCheck[]> {
  return await HttpNative.testConnectivity();
}

export async function listPresets(): Promise<Preset[]> {
  return await PresetsNative.list();
}

export async function createPreset(name: string): Promise<Preset> {
  return await PresetsNative.create(name);
}

export async function renamePreset(id: string, name: string): Promise<Preset> {
  return await PresetsNative.rename(id, name);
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
    onEvent,
  );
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
    onEvent,
  );
}
