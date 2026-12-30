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
  ExtractedArchive,
  GitRemoteTarget,
  GitVerification,
  InstalledSkill,
  LocalReimportConfirmation,
  LocalState,
  OperationEvent,
  PathInfo,
  PendingInspection,
  PreparedUrlRoot,
  Preset,
  PresetDeploymentOutcome,
  PresetSyncOutcome,
  RepositorySnapshot,
  ResolvedLocalPath,
  Settings,
  SkillDeploymentPair,
  SkillScanResult,
  SkillSource,
  SkillMetadata,
  SnapshotSkill,
  StagedSkill,
  TakeoverOrigin,
  UpdateConflictPolicy,
  UpdateOutcome,
  ValidatedUpdate,
  UpdateState,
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

/** Cancels every active operation task; RAII artifact instances clean up via dispose or GC. */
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

/** Extracts a ZIP archive into a disposable instance, or null when its digest matches. */
export async function extractZip(
  path: string,
  oldDigest: string | null,
): Promise<ExtractedArchive | null> {
  const taskId = `extract-zip-${randomUUID()}`;
  registerTask(taskId);
  try {
    return await FsNative.extractZip(path, oldDigest, taskId, () => {});
  } finally {
    try {
      unregisterTask(taskId);
    } catch {
      // Unregistering the extraction task's cancellation token never changes the result.
    }
  }
}

/** Stages a local candidate into a disposable instance for atomic commit. */
export async function stageLocalSkill(
  sourceRoot: string,
  metadata: SkillMetadata,
  source: SkillSource | null,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<StagedSkill> {
  return await FsNative.stageSkill(sourceRoot, metadata, source, taskId, onEvent);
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

/** Commits and consumes one staged skill instance into the library under the write lock. */
export async function commitPrepared(
  staged: StagedSkill,
  taskId: string,
  onEvent: OperationEventCallback,
  confirmedLocal: LocalReimportConfirmation | null = null,
): Promise<CommitOutcome> {
  return await LibraryNative.commitPrepared(staged, confirmedLocal, taskId, onEvent);
}

/** Takes over and consumes one staged Agent candidate instance atomically. */
export async function commitTakeover(
  staged: StagedSkill,
  origin: TakeoverOrigin,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<CommitOutcome> {
  return await LibraryNative.commitTakeover(staged, origin, taskId, onEvent);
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

/** Replaces one Skill's files and record with a staged instance under the write lock. */
export async function commitUpdate(
  staged: StagedSkill,
  id: string,
  expectedRootRelpath: string,
  conflictPolicy: UpdateConflictPolicy,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<UpdateOutcome> {
  return await LibraryNative.commitUpdate(
    staged,
    id,
    expectedRootRelpath,
    conflictPolicy,
    taskId,
    onEvent,
  );
}

/** Fetches a GitHub URL snapshot owned by the returned instance. */
export async function discoverUrlSnapshot(
  input: string,
  taskId: string,
  onEvent: OperationEventCallback = () => {},
): Promise<RepositorySnapshot> {
  return await GitNative.discover(input, taskId, onEvent);
}

/** Validates, prefetches and stages selected roots in isolation, per root. */
export async function prepareUrlRoots(
  snapshot: RepositorySnapshot,
  roots: string[],
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<PreparedUrlRoot[]> {
  return await GitNative.prepareRoots(snapshot, roots, taskId, onEvent);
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

/** Fetches one remote revision as a snapshot owned by the returned instance. */
export async function fetchGitSnapshot(
  url: string,
  reference: string,
  revision: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<RepositorySnapshot> {
  return await GitNative.fetchSnapshot(url, reference, revision, taskId, onEvent);
}

/** Resolves one snapshot Skill root and its Git identity. */
export async function inspectSnapshotSkill(
  snapshot: RepositorySnapshot,
  source: SkillSource,
  taskId: string,
  onEvent: OperationEventCallback,
  knownRoot?: string | null,
): Promise<SnapshotSkill> {
  return await GitNative.inspectSnapshotSkill(
    snapshot,
    source,
    knownRoot ?? null,
    taskId,
    onEvent,
  );
}

/** Stages one resolved snapshot Skill into a disposable instance. */
export async function stageSnapshotSkill(
  snapshot: RepositorySnapshot,
  root: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<StagedSkill> {
  return await GitNative.stageSnapshotSkill(snapshot, root, taskId, onEvent);
}

/** Downloads a remote Skill source into a disposable staged instance. */
export async function downloadSource(
  source: SkillSource,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<StagedSkill> {
  return await SourcesNative.download(source, taskId, onEvent);
}

/** Downloads a remote Skill source outside any operation queue, for previews. */
export async function downloadTransientSource(
  source: SkillSource,
): Promise<StagedSkill> {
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

/** Inspects paths without following links, including Windows junction detection. */
export async function inspectPaths(paths: string[]): Promise<PathInfo[]> {
  return await FsNative.inspectPaths(paths);
}

/** Reads an external UTF-8 text file with one bounded native read; null when missing. */
export async function readLimitedTextFile(path: string, maxBytes: number): Promise<string | null> {
  return await FsNative.readLimitedTextFile(path, maxBytes);
}

/** Computes a directory tree's content hash, file count and total bytes. */
export async function contentSummary(
  path: string,
  purpose: "version" | "protection",
): Promise<ContentSummary> {
  return await FsNative.contentSummary(path, purpose);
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
  rootPath: string,
): Promise<PendingInspection> {
  return await AgentsNative.inspectPending(rootPath);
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

export async function clearDanglingLink(
  agentKey: string,
  scope: DeploymentScope,
  expectedRoot: string,
  dirName: string,
  taskId: string,
  onEvent: OperationEventCallback,
): Promise<string | null> {
  return await AgentsNative.clearDanglingLink(agentKey, scope, expectedRoot, dirName, taskId, onEvent);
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
