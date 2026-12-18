import { nativeModule } from "nsh";
import type {
  AgentAdapter,
  AgentDeleteResult,
  AgentDeploymentRecord,
  AgentDraft,
  AgentPatch,
  AgentRecord,
  AgentUpdateResult,
  CheckUpdatesReport,
  ConnectivityCheck,
  ContentSummary,
  DeleteReport,
  DeploymentOutcome,
  DownloadedSource,
  DeployMode,
  InstalledSkill,
  InstallResult,
  JobEvent,
  LocalDiscovery,
  LocalImportReport,
  LocalState,
  PathInfo,
  PendingInspection,
  Settings,
  SkillDeploymentPair,
  SkillSource,
  UpdateConflictPolicy,
  UrlDiscovery,
} from "./types";

type JobEventCallback = (event: JobEvent) => void;

interface NativeModules {
  AppNative: {
    schemaVersion(): number;
    discoverUrlImport(input: string): Promise<unknown>;
    discardUrlImport(): Promise<void>;
    urlImportSnapshot(): Promise<unknown>;
    importUrlCandidates(
      sessionId: string,
      ids: unknown,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    chooseLocalImport(kind: string): Promise<unknown>;
    discoverLocalImport(paths: unknown): Promise<unknown>;
    scanAgentsLocalImport(): Promise<unknown>;
    rescanLocalImport(): Promise<unknown>;
    localImportSnapshot(): Promise<unknown>;
    discardLocalImport(): Promise<unknown>;
    importLocalCandidates(
      ids: unknown,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    shutdownLocalImport(): Promise<void>;
    installFromSource(
      source: unknown,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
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
    renameSkill(
      id: string,
      newName: string,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    deleteSkills(
      ids: unknown,
      confirmModified: boolean,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    checkUpdates(
      ids: unknown,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
    applyUpdate(
      id: string,
      conflictPolicy: string,
      jobId: string,
      onEvent: JobEventCallback,
    ): Promise<unknown>;
  };
  HttpNative: {
    request(url: string, timeoutMs: number, maxBytes: number): Promise<string>;
    testConnectivity(): Promise<unknown>;
  };
  SourcesNative: {
    download(source: unknown): Promise<unknown>;
    release(id: string): Promise<void>;
  };
  FsNative: {
    inspectPaths(paths: string[]): Promise<unknown>;
    listDirectory(path: string): Promise<unknown>;
    readTextFile(path: string, maxBytes: number): Promise<string>;
    contentSummary(path: string): Promise<unknown>;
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
}

const { AppNative, HttpNative, SourcesNative, FsNative, StoreNative, AgentsNative } =
  nativeModule<NativeModules>("skills-manager-nsh/native");

export async function discoverUrlImport(input: string): Promise<UrlDiscovery> {
  return await AppNative.discoverUrlImport(input) as UrlDiscovery;
}

export async function discardUrlImport(): Promise<void> {
  await AppNative.discardUrlImport();
}

export async function urlImportSnapshot(): Promise<UrlDiscovery | null> {
  return await AppNative.urlImportSnapshot() as UrlDiscovery | null;
}

export async function importUrlCandidates(
  sessionId: string,
  ids: string[],
  jobId: string,
  onEvent: JobEventCallback,
): Promise<LocalImportReport> {
  return await AppNative.importUrlCandidates(sessionId, ids, jobId, onEvent) as LocalImportReport;
}

export async function chooseLocalImport(kind: "folder" | "zip"): Promise<LocalDiscovery | null> {
  return await AppNative.chooseLocalImport(kind) as LocalDiscovery | null;
}

export async function discoverLocalImport(paths: string[]): Promise<LocalDiscovery> {
  return await AppNative.discoverLocalImport(paths) as LocalDiscovery;
}

export async function scanAgentsLocalImport(): Promise<LocalDiscovery> {
  return await AppNative.scanAgentsLocalImport() as LocalDiscovery;
}

export async function rescanLocalImport(): Promise<LocalDiscovery> {
  return await AppNative.rescanLocalImport() as LocalDiscovery;
}

export async function localImportSnapshot(): Promise<LocalDiscovery> {
  return await AppNative.localImportSnapshot() as LocalDiscovery;
}

export async function discardLocalImport(): Promise<LocalDiscovery> {
  return await AppNative.discardLocalImport() as LocalDiscovery;
}

export async function importLocalCandidates(
  ids: string[],
  jobId: string,
  onEvent: JobEventCallback,
): Promise<LocalImportReport> {
  return await AppNative.importLocalCandidates(ids, jobId, onEvent) as LocalImportReport;
}

export async function shutdownLocalImport(): Promise<void> {
  return await AppNative.shutdownLocalImport();
}

export function schemaVersion(): number {
  return AppNative.schemaVersion();
}

/** Fetches a URL with the app's proxy settings and returns its UTF-8 body. */
export async function httpRequest(
  url: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<string> {
  return await HttpNative.request(url, timeoutMs, maxBytes);
}

/** Downloads a remote Skill source and keeps its files until released. */
export async function downloadSource(source: SkillSource): Promise<DownloadedSource> {
  return await SourcesNative.download(source) as DownloadedSource;
}

/** Releases a downloaded Skill and removes its temporary files. */
export async function releaseDownload(id: string): Promise<void> {
  await SourcesNative.release(id);
}

/** Inspects paths without following links, including Windows junction detection. */
export async function inspectPaths(paths: string[]): Promise<PathInfo[]> {
  return await FsNative.inspectPaths(paths) as PathInfo[];
}

/** Lists one directory's entry names, sorted. */
export async function listDirectory(path: string): Promise<string[]> {
  return await FsNative.listDirectory(path) as string[];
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

export async function installFromSource(
  source: SkillSource,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<InstallResult> {
  return await AppNative.installFromSource(source, jobId, onEvent) as InstallResult;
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

export async function renameSkill(
  id: string,
  newName: string,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<InstalledSkill> {
  return await AppNative.renameSkill(id, newName, jobId, onEvent) as InstalledSkill;
}

export async function deleteSkills(
  ids: string[],
  confirmModified: boolean,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<DeleteReport> {
  return await AppNative.deleteSkills(
    ids,
    confirmModified,
    jobId,
    onEvent,
  ) as DeleteReport;
}

export async function checkUpdates(
  ids: string[],
  jobId: string,
  onEvent: JobEventCallback,
): Promise<CheckUpdatesReport> {
  return await AppNative.checkUpdates(ids, jobId, onEvent) as CheckUpdatesReport;
}

export async function applyUpdate(
  id: string,
  conflictPolicy: UpdateConflictPolicy,
  jobId: string,
  onEvent: JobEventCallback,
): Promise<InstalledSkill> {
  return await AppNative.applyUpdate(
    id,
    conflictPolicy,
    jobId,
    onEvent,
  ) as InstalledSkill;
}
