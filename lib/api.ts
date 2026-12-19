import { nativeModule } from "nsh";
import { randomUUID } from "crypto";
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
  JobEvent,
  LocalState,
  OperationProgress,
  PathInfo,
  PendingInspection,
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
  UpdatePreparation,
  UpdateState,
  UrlRootValidation,
  UrlSnapshotDiscovery,
} from "./types";

type JobEventCallback = (event: JobEvent) => void;

interface NativeModules {
  AppNative: {
    cancelJob(id: string): void;
    setSkillDeployment(
      agentKey: string,
      skillId: string,
      enabled: boolean,
      mode: DeployMode,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    dataDirectory(): Promise<unknown>;
  };
  HttpNative: {
    request(url: string, timeoutMs: number, maxBytes: number): Promise<string>;
    testConnectivity(): Promise<unknown>;
  };
  SourcesNative: {
    canonicalize(source: unknown): Promise<unknown>;
    download(
      source: unknown,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    release(id: string): Promise<void>;
  };
  FsNative: {
    inspectPaths(paths: string[]): Promise<unknown>;
    readTextFile(path: string, maxBytes: number): Promise<string>;
    contentSummary(path: string): Promise<unknown>;
    resolveLocalPath(input: string): Promise<unknown>;
    scanSkillDirectory(path: string, maxEntries: number): Promise<unknown>;
    scanSkillCandidates(root: string): Promise<unknown>;
    extractZip(path: string, oldDigest: string | null): Promise<unknown>;
    stageSkill(sourceRoot: string, metadata: unknown, jobId: string): Promise<unknown>;
    releaseStaged(id: string): Promise<void>;
    releaseArchive(id: string): Promise<void>;
    writeLogs(category: string, messages: string[]): Promise<void>;
  };
  StoreNative: {
    skills(): Promise<unknown>;
    skill(id: string): Promise<unknown>;
    updateSkillLocalState(
      id: string,
      currentHash: string | null,
      localState: LocalState,
      updatedAt: number,
    ): Promise<unknown>;
    gitVerification(id: string): Promise<unknown>;
    updateUpdateCheck(
      id: string,
      remoteRevision: string | null,
      updateState: UpdateState,
      checkedAt: number,
      lastError: string | null,
      verification: GitVerification | null,
    ): Promise<void>;
    deploymentPairs(): Promise<unknown>;
    agentRecords(): Promise<unknown>;
    deploymentsForRoot(root: string): Promise<unknown>;
    getSettings(): Promise<unknown>;
    saveSettings(settings: unknown): Promise<unknown>;
  };
  AgentsNative: {
    adapters(): Promise<unknown>;
    inspectPending(agentKeys: string[]): Promise<unknown>;
    chooseDirectory(): Promise<unknown>;
    create(draft: unknown): Promise<unknown>;
    update(agentKey: string, patch: unknown): Promise<unknown>;
    delete(agentKey: string): Promise<unknown>;
  };
  JobsNative: {
    open(id: string): Promise<void>;
    close(id: string): Promise<void>;
    shutdown(): Promise<void>;
  };
  DialogNative: {
    choosePaths(kind: string): Promise<unknown>;
  };
  LibraryNative: {
    prepareInstall(
      source: unknown,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    commitPrepared(
      handleId: string,
      source: unknown,
      progress: OperationProgress,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    commitTakeover(
      handleId: string,
      origin: TakeoverOrigin,
      progress: OperationProgress,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    renameSkill(
      id: string,
      newName: string,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    deleteSkill(
      id: string,
      confirmModified: boolean,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    prepareUpdate(
      id: string,
      conflictPolicy: UpdateConflictPolicy,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    applyPreparedUpdate(
      handleId: string,
      id: string,
      expectedRootRelpath: string,
      conflictPolicy: UpdateConflictPolicy,
      progress: OperationProgress,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
  };
  GitNative: {
    discover(input: string, jobId: string): Promise<unknown>;
    validateRoots(
      snapshotId: string,
      roots: string[],
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    materialize(
      snapshotId: string,
      roots: string[],
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    stageSkill(
      snapshotId: string,
      root: string,
      metadata: SkillMetadata,
      jobId: string,
    ): Promise<unknown>;
    resolveTarget(
      url: string,
      gitRef: string | null,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    fetchSnapshot(
      url: string,
      reference: string,
      revision: string,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    inspectSnapshotSkill(
      snapshotId: string,
      source: SkillSource,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    stageSnapshotSkill(
      snapshotId: string,
      root: string,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    release(snapshotId: string): Promise<void>;
  };
}

const {
  AppNative,
  HttpNative,
  SourcesNative,
  FsNative,
  StoreNative,
  AgentsNative,
  JobsNative,
  DialogNative,
  LibraryNative,
  GitNative,
} = nativeModule<NativeModules>("skills-manager-nsh/native");

/** Fetches a URL with the app's proxy settings and returns its UTF-8 body. */
export async function httpRequest(
  url: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<string> {
  return await HttpNative.request(url, timeoutMs, maxBytes);
}

/** Opens a shared native job token for a TSX-orchestrated operation. */
export async function openJob(id: string): Promise<void> {
  await JobsNative.open(id);
}

/** Closes a shared native job token. */
export async function closeJob(id: string): Promise<void> {
  await JobsNative.close(id);
}

/** Cancels every active TSX job and releases all temporary native artifacts. */
export async function shutdownJobs(): Promise<void> {
  await JobsNative.shutdown();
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
  jobId: string,
): Promise<StagedSkill> {
  return await FsNative.stageSkill(sourceRoot, metadata, jobId) as StagedSkill;
}

/** Releases one staged skill handle. */
export async function releaseStaged(id: string): Promise<void> {
  await FsNative.releaseStaged(id);
}

/** Releases one extracted ZIP archive handle. */
export async function releaseArchive(id: string): Promise<void> {
  await FsNative.releaseArchive(id);
}

/** Appends diagnostic lines to the application log. */
export async function writeLogs(category: string, messages: string[]): Promise<void> {
  await FsNative.writeLogs(category, messages);
}

/** Validates a stored source and returns its canonical form. */
export async function canonicalizeSource(source: SkillSource): Promise<SkillSource> {
  return await SourcesNative.canonicalize(source) as SkillSource;
}

/** Canonicalizes an install source and rejects duplicate lineage before download. */
export async function prepareInstall(
  source: SkillSource,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<SkillSource> {
  return await LibraryNative.prepareInstall(source, jobId, onEvent) as SkillSource;
}

/** Commits one staged skill into the library on the maintenance lane. */
export async function commitPrepared(
  handleId: string,
  source: SkillSource | null,
  progress: OperationProgress,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<CommitOutcome> {
  return await LibraryNative.commitPrepared(
    handleId,
    source,
    progress,
    jobId,
    onEvent,
  ) as CommitOutcome;
}

/** Takes over one staged Agent candidate into the library atomically. */
export async function commitTakeover(
  handleId: string,
  origin: TakeoverOrigin,
  progress: OperationProgress,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<CommitOutcome> {
  return await LibraryNative.commitTakeover(
    handleId,
    origin,
    progress,
    jobId,
    onEvent,
  ) as CommitOutcome;
}

export async function renameSkill(
  id: string,
  newName: string,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<InstalledSkill> {
  return await LibraryNative.renameSkill(id, newName, jobId, onEvent) as InstalledSkill;
}

/** Deletes one Skill atomically, retracting deployments first when needed. */
export async function deleteSkill(
  id: string,
  confirmModified: boolean,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<DeletedItem> {
  return await LibraryNative.deleteSkill(
    id,
    confirmModified,
    jobId,
    onEvent,
  ) as DeletedItem;
}

/** Checks local update preconditions and returns the canonical source to download. */
export async function prepareUpdate(
  id: string,
  conflictPolicy: UpdateConflictPolicy,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<UpdatePreparation> {
  return await LibraryNative.prepareUpdate(
    id,
    conflictPolicy,
    jobId,
    onEvent,
  ) as UpdatePreparation;
}

/** Replaces one Skill's files and record with a staged download on the maintenance lane. */
export async function applyPreparedUpdate(
  handleId: string,
  id: string,
  expectedRootRelpath: string,
  conflictPolicy: UpdateConflictPolicy,
  progress: OperationProgress,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<InstalledSkill> {
  return await LibraryNative.applyPreparedUpdate(
    handleId,
    id,
    expectedRootRelpath,
    conflictPolicy,
    progress,
    jobId,
    onEvent,
  ) as InstalledSkill;
}

/** Fetches a GitHub URL snapshot and keeps it alive for one import session. */
export async function discoverUrlSnapshot(
  input: string,
  jobId: string,
): Promise<UrlSnapshotDiscovery> {
  return await GitNative.discover(input, jobId) as UrlSnapshotDiscovery;
}

/** Validates selected roots against the fetched snapshot tree. */
export async function validateUrlRoots(
  snapshotId: string,
  roots: string[],
  jobId: string,
  onEvent: JobEventCallback,
): Promise<UrlRootValidation[]> {
  return await GitNative.validateRoots(snapshotId, roots, jobId, onEvent) as UrlRootValidation[];
}

/** Materializes selected snapshot paths in the shared checkout. */
export async function materializeUrlRoots(
  snapshotId: string,
  roots: string[],
  jobId: string,
  onEvent: JobEventCallback,
): Promise<void> {
  await GitNative.materialize(snapshotId, roots, jobId, onEvent);
}

/** Stages one snapshot path with its revision and Git identity attached. */
export async function stageUrlSkill(
  snapshotId: string,
  root: string,
  metadata: SkillMetadata,
  jobId: string,
): Promise<StagedSkill> {
  return await GitNative.stageSkill(snapshotId, root, metadata, jobId) as StagedSkill;
}

/** Resolves the remote reference and revision of a GitHub source URL. */
export async function resolveGitTarget(
  url: string,
  gitRef: string | null,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<GitRemoteTarget> {
  return await GitNative.resolveTarget(
    url,
    gitRef,
    jobId,
    onEvent,
  ) as GitRemoteTarget;
}

/** Fetches one remote revision as a snapshot and keeps its checkout alive. */
export async function fetchGitSnapshot(
  url: string,
  reference: string,
  revision: string,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<GitSnapshot> {
  return await GitNative.fetchSnapshot(
    url,
    reference,
    revision,
    jobId,
    onEvent,
  ) as GitSnapshot;
}

/** Resolves one snapshot Skill root and its Git identity. */
export async function inspectSnapshotSkill(
  snapshotId: string,
  source: SkillSource,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<SnapshotSkill> {
  return await GitNative.inspectSnapshotSkill(
    snapshotId,
    source,
    jobId,
    onEvent,
  ) as SnapshotSkill;
}

/** Downloads one resolved snapshot Skill into a staged handle. */
export async function stageSnapshotSkill(
  snapshotId: string,
  root: string,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<SnapshotDownload> {
  return await GitNative.stageSnapshotSkill(
    snapshotId,
    root,
    jobId,
    onEvent,
  ) as SnapshotDownload;
}

/** Releases one snapshot handle and its checkout directory. */
export async function releaseUrlSnapshot(snapshotId: string): Promise<void> {
  await GitNative.release(snapshotId);
}

/** Downloads a remote Skill source for an operation job and keeps its files until released. */
export async function downloadSource(
  source: SkillSource,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<DownloadedSource> {
  return await SourcesNative.download(source, jobId, onEvent) as DownloadedSource;
}

/** Downloads a remote Skill source outside any operation queue, for previews. */
export async function downloadTransientSource(
  source: SkillSource,
): Promise<DownloadedSource> {
  const token = `download-${randomUUID()}`;
  await JobsNative.open(token);
  try {
    return await SourcesNative.download(source, token, () => {}) as DownloadedSource;
  } finally {
    try {
      await JobsNative.close(token);
    } catch {
      // Cleaning up the transient token never changes the download result.
    }
  }
}

/** Releases a downloaded Skill and removes its temporary files. */
export async function releaseDownload(id: string): Promise<void> {
  await SourcesNative.release(id);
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

/** Records one update check result. */
export async function updateUpdateCheck(
  id: string,
  remoteRevision: string | null,
  updateState: UpdateState,
  checkedAt: number,
  lastError: string | null,
  verification: GitVerification | null,
): Promise<void> {
  await StoreNative.updateUpdateCheck(
    id,
    remoteRevision,
    updateState,
    checkedAt,
    lastError,
    verification,
  );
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
export async function chooseAgentDirectory(): Promise<string | null> {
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

/** Requests cancellation of a queued or running native job. */
export function cancelJob(id: string): void {
  AppNative.cancelJob(id);
}

export async function setSkillDeployment(
  agentKey: string,
  skillId: string,
  enabled: boolean,
  mode: DeployMode,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<DeploymentOutcome> {
  return await AppNative.setSkillDeployment(
    agentKey,
    skillId,
    enabled,
    mode,
    jobId,
    onEvent,
  ) as DeploymentOutcome;
}

export async function testConnectivity(): Promise<ConnectivityCheck[]> {
  return await HttpNative.testConnectivity() as ConnectivityCheck[];
}

export async function dataDirectory(): Promise<string> {
  return await AppNative.dataDirectory() as string;
}
