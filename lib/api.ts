import { nativeModule } from "nsh";
import type {
  AgentDirectorySnapshot,
  AgentDraft,
  AgentPatch,
  AgentSkillPreview,
  AgentSummary,
  AgentWriteResult,
  DeploymentDrawer,
  DeployMode,
  DownloadedSource,
  SkillDeploymentSummary,
  LocalDiscovery,
  ConnectivityCheck,
  InstalledSkill,
  SkillDescription,
  SkillDetail,
  OperationEvent,
  OperationSnapshot,
  Settings,
  SettingsPatch,
  SkillSource,
  UpdateConflictPolicy,
  UrlDiscovery,
} from "./types";

interface NativeModules {
  AppNative: {
    schemaVersion(): number;
    discoverUrlImport(input: string): Promise<unknown>;
    discardUrlImport(): Promise<void>;
    urlImportSnapshot(): Promise<unknown>;
    importUrlCandidates(sessionId: string, ids: unknown): unknown;
    chooseLocalImport(kind: string): Promise<unknown>;
    discoverLocalImport(paths: unknown): Promise<unknown>;
    scanAgentsLocalImport(): Promise<unknown>;
    rescanLocalImport(): Promise<unknown>;
    localImportSnapshot(): Promise<unknown>;
    discardLocalImport(): Promise<unknown>;
    importLocalCandidates(ids: unknown): unknown;
    shutdownLocalImport(): Promise<void>;
    installFromSource(source: unknown, label: unknown): unknown;
    activeOperation(): unknown;
    operationSnapshot(id: string): unknown;
    cancelOperation(id: string): unknown;
    subscribeOperations(onEvent: (value: OperationEvent) => void): Promise<void>;
    getSettings(): Promise<unknown>;
    updateSettings(patch: unknown): Promise<unknown>;
    listAgents(): Promise<unknown>;
    agentDirectory(agentKey: string): Promise<unknown>;
    agentSkillPreview(agentKey: string, entryPath: string): Promise<unknown>;
    setAgentVisible(agentKey: string, visible: boolean): Promise<unknown>;
    setAgentOrder(agentKeys: string[]): Promise<unknown>;
    chooseAgentDirectory(): Promise<unknown>;
    createAgent(draft: unknown): Promise<unknown>;
    updateAgent(agentKey: string, patch: unknown): Promise<unknown>;
    deleteAgent(agentKey: string): Promise<unknown>;
    deploymentDrawer(agentKey: string): Promise<unknown>;
    setSkillDeployment(
      agentKey: string,
      skillId: string,
      enabled: boolean,
      mode: DeployMode,
    ): unknown;
    deploymentSummary(): Promise<unknown>;
    dataDirectory(): Promise<unknown>;
    homeDirectory(): Promise<unknown>;
    listSkills(): Promise<unknown>;
    skillDescriptions(): Promise<unknown>;
    skillDetail(id: string): Promise<unknown>;
    renameSkill(id: string, newName: string): unknown;
    deleteSkills(ids: unknown, confirmModified: boolean): unknown;
    checkUpdates(ids: unknown): unknown;
    applyUpdate(id: string, conflictPolicy: string): unknown;
  };
  HttpNative: {
    request(url: string, timeoutMs: number, maxBytes: number): Promise<string>;
    testConnectivity(): Promise<unknown>;
  };
  SourcesNative: {
    download(source: unknown): Promise<unknown>;
    release(id: string): Promise<void>;
  };
}

const { AppNative, HttpNative, SourcesNative } =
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

export function importUrlCandidates(sessionId: string, ids: string[]): string {
  return AppNative.importUrlCandidates(sessionId, ids) as string;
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

export function importLocalCandidates(ids: string[]): string {
  return AppNative.importLocalCandidates(ids) as string;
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

export function installFromSource(
  source: SkillSource,
  label: { name: string; source: string },
): string {
  return AppNative.installFromSource(source, label) as string;
}

export function activeOperation(): OperationSnapshot | null {
  return AppNative.activeOperation() as OperationSnapshot | null;
}

export function operationSnapshot(id: string): OperationSnapshot | null {
  return AppNative.operationSnapshot(id) as OperationSnapshot | null;
}

export function cancelOperation(id: string): OperationSnapshot {
  return AppNative.cancelOperation(id) as OperationSnapshot;
}

export async function subscribeOperations(
  onEvent: (event: OperationEvent) => void,
): Promise<void> {
  return await AppNative.subscribeOperations(onEvent);
}

export async function getSettings(): Promise<Settings> {
  return await AppNative.getSettings() as Settings;
}

export async function updateSettings(patch: SettingsPatch): Promise<Settings> {
  return await AppNative.updateSettings(patch) as Settings;
}

export async function listAgents(): Promise<AgentSummary[]> {
  return await AppNative.listAgents() as AgentSummary[];
}

export async function agentDirectory(agentKey: string): Promise<AgentDirectorySnapshot> {
  return await AppNative.agentDirectory(agentKey) as AgentDirectorySnapshot;
}

export async function agentSkillPreview(
  agentKey: string,
  entryPath: string,
): Promise<AgentSkillPreview> {
  return await AppNative.agentSkillPreview(agentKey, entryPath) as AgentSkillPreview;
}

export async function setAgentVisible(agentKey: string, visible: boolean): Promise<AgentSummary[]> {
  return await AppNative.setAgentVisible(agentKey, visible) as AgentSummary[];
}

/** Saves the order the Agents were dragged into and returns the reordered list. */
export async function setAgentOrder(agentKeys: string[]): Promise<AgentSummary[]> {
  return await AppNative.setAgentOrder(agentKeys) as AgentSummary[];
}

/** Opens the platform directory picker; null means the user cancelled. */
export async function chooseAgentDirectory(): Promise<string | null> {
  return await AppNative.chooseAgentDirectory() as string | null;
}

export async function createAgent(draft: AgentDraft): Promise<AgentSummary[]> {
  return await AppNative.createAgent(draft) as AgentSummary[];
}

export async function updateAgent(
  agentKey: string,
  patch: AgentPatch,
): Promise<AgentWriteResult> {
  return await AppNative.updateAgent(agentKey, patch) as AgentWriteResult;
}

export async function deleteAgent(agentKey: string): Promise<AgentWriteResult> {
  return await AppNative.deleteAgent(agentKey) as AgentWriteResult;
}

export async function deploymentDrawer(agentKey: string): Promise<DeploymentDrawer> {
  return await AppNative.deploymentDrawer(agentKey) as DeploymentDrawer;
}

/** Queues one Skill deployment or retraction and returns its operation id. */
export function setSkillDeployment(
  agentKey: string,
  skillId: string,
  enabled: boolean,
  mode: DeployMode,
): string {
  return AppNative.setSkillDeployment(agentKey, skillId, enabled, mode) as string;
}

export async function deploymentSummary(): Promise<SkillDeploymentSummary[]> {
  return await AppNative.deploymentSummary() as SkillDeploymentSummary[];
}

export async function testConnectivity(): Promise<ConnectivityCheck[]> {
  return await HttpNative.testConnectivity() as ConnectivityCheck[];
}

export async function dataDirectory(): Promise<string> {
  return await AppNative.dataDirectory() as string;
}

/** The user's home directory, the one `~` stands for. */
export async function homeDirectory(): Promise<string> {
  return await AppNative.homeDirectory() as string;
}

export async function listSkills(): Promise<InstalledSkill[]> {
  return await AppNative.listSkills() as InstalledSkill[];
}

export async function skillDetail(id: string): Promise<SkillDetail> {
  return await AppNative.skillDetail(id) as SkillDetail;
}

/** Every Skill's SKILL.md description; unreadable manifests come back null. */
export async function skillDescriptions(): Promise<SkillDescription[]> {
  return await AppNative.skillDescriptions() as SkillDescription[];
}

export function renameSkill(id: string, newName: string): string {
  return AppNative.renameSkill(id, newName) as string;
}

export function deleteSkills(ids: string[], confirmModified = false): string {
  return AppNative.deleteSkills(ids, confirmModified) as string;
}

export function checkUpdates(ids: string[]): string {
  return AppNative.checkUpdates(ids) as string;
}

export function applyUpdate(id: string, conflictPolicy: UpdateConflictPolicy): string {
  return AppNative.applyUpdate(id, conflictPolicy) as string;
}
