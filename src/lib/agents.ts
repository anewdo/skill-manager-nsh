import { AgentsNative, FsNative, parseSkillManifest, StoreNative } from "skills-manager-nsh-native";
import { classifyEntry, deploymentAnomaly } from "./deployment-path";
import { appError, toAppError } from "./errors";
import { skillRootPath } from "./library";
import {
  directChildName,
  displayPath,
  joinHome,
  nameKey,
  normalizePath,
  pathKey,
} from "./paths";
import { readManifestPreview } from "./skill-file";
import type {
  AgentAdapter,
  AgentDeploymentRecord,
  AgentDirectoryEntry,
  AgentDirectorySnapshot,
  AgentRecord,
  AgentSkillPreview,
  AgentSummary,
  AppError,
  InstalledSkill,
  PathInfo,
  ScannedDirectoryEntry,
  Settings,
} from "./types";

const MAX_ENTRIES = 4096;
const BACKUP_PREFIX = ".skills-manager-backup-";
const STAGING_PREFIX = ".skills-manager-staging-";

interface LibrarySource {
  skill: InstalledSkill;
  path: string | null;
  info: PathInfo | undefined;
}

let adaptersPromise: Promise<AgentAdapter[]> | null = null;

/** Loads the built-in Agent adapter table once. */
export function loadAgentAdapters(): Promise<AgentAdapter[]> {
  if (adaptersPromise === null) {
    adaptersPromise = Promise.resolve()
      .then(() => AgentsNative.adapters())
      .catch((error) => {
        adaptersPromise = null;
        throw error;
      });
  }
  return adaptersPromise;
}

export interface ResolvedAgentView {
  key: string;
  display_name: string;
  is_custom: boolean;
  main_path: string;
  skills_path: string;
  project_skills_relative: string | null;
}

/** Combines the adapter table, custom records and settings into ordered Agents. */
export function resolveAgents(input: {
  adapters: AgentAdapter[];
  records: AgentRecord[];
  settings: Settings;
  home: string;
}): ResolvedAgentView[] {
  const builtinKeys = new Set(input.adapters.map((adapter) => adapter.key));
  const agents: ResolvedAgentView[] = [];

  for (const adapter of input.adapters) {
    agents.push({
      key: adapter.key,
      display_name: adapter.displayName,
      is_custom: false,
      main_path: joinHome(input.home, adapter.detectionDir),
      skills_path: joinHome(input.home, adapter.skillsDir),
      project_skills_relative: adapter.projectSkillsDir || null,
    });
  }

  const custom = input.records
    .filter((record) => !builtinKeys.has(record.key))
    .slice()
    .sort((left, right) => {
      const byName = compareStrings(left.displayName.toLowerCase(), right.displayName.toLowerCase());
      return byName !== 0 ? byName : compareStrings(left.key, right.key);
    });
  for (const record of custom) {
    agents.push({
      key: record.key,
      display_name: record.displayName,
      is_custom: true,
      main_path: record.globalSkillsPath,
      skills_path: record.globalSkillsPath,
      project_skills_relative: record.projectSkillsRelative,
    });
  }

  const order = input.settings.agentOrder;
  return agents
    .map((agent, index) => {
      const position = order.indexOf(agent.key);
      return { agent, index, rank: position === -1 ? Number.MAX_SAFE_INTEGER : position };
    })
    .sort((left, right) =>
      left.rank !== right.rank ? left.rank - right.rank : left.index - right.index
    )
    .map((entry) => entry.agent);
}

/** Combines the adapter table, custom records, settings and detection into Agent rows. */
export async function computeAgentSummaries(input: {
  adapters: AgentAdapter[];
  records: AgentRecord[];
  settings: Settings;
  home: string;
}): Promise<AgentSummary[]> {
  const hidden = new Set(input.settings.hiddenAgents);
  const agents: AgentSummary[] = resolveAgents(input).map((agent) => ({
    key: agent.key,
    display_name: agent.display_name,
    is_custom: agent.is_custom,
    detected: agent.is_custom,
    visible: !hidden.has(agent.key),
    main_path: agent.main_path,
    skills_path: agent.skills_path,
    project_skills_relative: agent.project_skills_relative,
    path_exists: false,
  }));

  const paths: string[] = [];
  for (const agent of agents) {
    paths.push(agent.main_path, agent.skills_path);
  }
  const infos = await FsNative.inspectPaths(paths);
  agents.forEach((agent, index) => {
    if (!agent.is_custom) {
      agent.detected = infos[index * 2]?.targetExists === true;
    }
    agent.path_exists = infos[index * 2 + 1]?.targetIsDir === true;
  });

  return agents;
}

/**
 * The Agent's Skills directory inside one project root; null when no relative
 * path could be resolved for the Agent.
 */
export function projectSkillsRoot(
  agent: Pick<AgentSummary, "project_skills_relative">,
  projectRoot: string,
): string | null {
  const relative = agent.project_skills_relative;
  if (relative === null || relative === "") {
    return null;
  }
  return joinHome(projectRoot, relative);
}

/** Reads one Agent's main Skills directory without creating or modifying anything. */
export async function scanAgentDirectory(input: {
  agent: AgentSummary;
  skills: InstalledSkill[];
  dataDir: string;
  /** The directory to read instead of the Agent's global Skills directory. */
  root?: string;
}): Promise<AgentDirectorySnapshot> {
  const root = input.root ?? input.agent.skills_path;
  const snapshot: AgentDirectorySnapshot = {
    agent_key: input.agent.key,
    root_path: root,
    exists: false,
    entries: [],
    issues: [],
    error: null,
    truncated: false,
    scanned_at: Date.now(),
  };

  let scan;
  try {
    scan = await FsNative.scanSkillDirectory(root, MAX_ENTRIES);
  } catch (error) {
    snapshot.error = appError("IO", errorMessage(error));
    return snapshot;
  }
  const rootInfo = scan.root;
  if (!rootInfo.targetExists) {
    const error = rootInfo.error ?? rootInfo.targetError;
    if (error !== null) {
      snapshot.error = appError("IO", error);
    }
    return snapshot;
  }
  snapshot.exists = true;
  if (!rootInfo.targetIsDir) {
    snapshot.error = appError("IO", `${root} is not a directory`);
    return snapshot;
  }

  const sources = new Map<string, LibrarySource>();
  const libraryRoots: string[] = [];
  for (const skill of input.skills) {
    let path: string | null;
    try {
      path = skillRootPath(input.dataDir, skill.rootRelpath);
    } catch {
      path = null;
    }
    sources.set(skill.id, { skill, path, info: undefined });
    if (path !== null) libraryRoots.push(path);
  }

  const libraryInfos = libraryRoots.length > 0
    ? await FsNative.inspectPaths(libraryRoots)
    : [];
  const libraryPaths = new Map<string, string>();
  let inspected = 0;
  for (const source of sources.values()) {
    if (source.path === null) continue;
    const info = libraryInfos[inspected++];
    source.info = info;
    if (info?.targetIsDir === true) {
      libraryPaths.set(pathKey(info.canonical ?? source.path), source.skill.displayName);
    }
  }

  const deployments = new Map<string, AgentDeploymentRecord>();
  for (const deployment of await StoreNative.deploymentsForRoot(root)) {
    deployments.set(deployment.dirKey, deployment);
  }

  for (const scanned of scan.entries) {
    if (snapshot.entries.length >= MAX_ENTRIES) {
      snapshot.truncated = true;
      break;
    }
    if (
      scanned.name.startsWith(BACKUP_PREFIX) ||
      scanned.name.startsWith(STAGING_PREFIX)
    ) {
      continue;
    }
    const record = deployments.get(nameKey(scanned.name));
    const found = directoryEntry(scanned, libraryPaths, record,
      record === undefined ? undefined : sources.get(record.skillId));
    if (found !== null) snapshot.entries.push(found);
  }
  if (scan.truncated) {
    snapshot.truncated = true;
  }

  snapshot.entries.sort((left, right) => {
    const byKey = compareStrings(nameKey(left.name), nameKey(right.name));
    if (byKey !== 0) {
      return byKey;
    }
    const byName = compareStrings(left.name, right.name);
    return byName !== 0 ? byName : compareStrings(left.path, right.path);
  });
  return snapshot;
}

/** Reads one scanned entry's SKILL.md for an explicit user preview. */
export async function previewAgentSkill(input: {
  agent: AgentSummary;
  entryPath: string;
  /** The directory the entry was scanned from, when it is not the global one. */
  root?: string;
}): Promise<AgentSkillPreview> {
  const root = input.root ?? input.agent.skills_path;
  const name = directChildName(root, input.entryPath);
  if (name === null) {
    throw appError("UNSAFE_PATH", "entry path is outside the Agent's Skills directory");
  }
  const candidate = normalizePath(input.entryPath);
  const [info] = await FsNative.inspectPaths([candidate]);
  if (info === undefined || !info.exists) {
    throw appError("IO", info?.error ?? "entry path does not exist");
  }
  if (info.isLink) {
    if (!info.targetIsDir) {
      throw appError("NOT_FOUND", "the linked Skill directory is unavailable");
    }
  } else if (!info.isDir) {
    throw appError("UNSAFE_PATH", "entry path is outside the Agent's Skills directory");
  }

  const manifest = await readManifestPreview(candidate);
  let description = "";
  try {
    description = parseSkillManifest(manifest.content, manifest.path).description;
  } catch {
    description = "";
  }
  return {
    path: displayPath(manifest.path),
    name,
    description,
    skill_md: manifest.content,
  };
}

function directoryEntry(
  scanned: ScannedDirectoryEntry,
  libraryPaths: ReadonlyMap<string, string>,
  record: AgentDeploymentRecord | undefined,
  registered: LibrarySource | undefined,
): AgentDirectoryEntry | null {
  const { name, path, info, metadata } = scanned;
  const source = registered?.path == null ? undefined : { path: registered.path, info: registered.info };
  const state = classifyEntry(info, source);
  if (state.kind === "real_directory" && metadata === null && record === undefined) return null;
  const entry = baseEntry(name, path);
  switch (state.kind) {
    case "missing":
      entry.detail = "entry was not found";
      break;
    case "unreadable":
      entry.detail = state.message;
      break;
    case "dangling_link":
      entry.kind = "dangling_link";
      entry.detail = state.detail;
      break;
    case "link_to_skill":
    case "link_elsewhere": {
      const match = libraryPaths.get(pathKey(info.canonical ?? info.linkTarget ?? ""));
      entry.kind = !info.targetIsDir ? "file" : match === undefined ? "external_link" : "library_link";
      entry.detail = info.linkTarget ?? undefined;
      entry.previewable = info.targetIsDir;
      entry.display_name = match;
      break;
    }
    case "real_directory":
      entry.kind = "skill";
      entry.previewable = true;
      break;
    case "file":
      entry.kind = "file";
      break;
    case "special":
      entry.detail = "unsupported file type";
      break;
  }
  if (entry.previewable) entry.description = metadata?.description;
  if (record !== undefined) {
    entry.skill_id = record.skillId;
    entry.anomaly = deploymentAnomaly(record.mode, state, source);
    if (entry.anomaly === undefined) {
      entry.managed = true;
      const skill = registered?.skill;
      entry.display_name = skill?.displayName;
      entry.managed_source = skill?.source != null &&
        (skill.source.marketplaceSkillId !== undefined || skill.source.sourceType === "well_known")
        ? "skills_sh" : "import";
    } else if (state.kind === "real_directory" && metadata === null) {
      entry.kind = "error";
      entry.previewable = false;
    }
  }
  return entry;
}

function baseEntry(name: string, path: string): AgentDirectoryEntry {
  return {
    name,
    path,
    kind: "error",
    managed: false,
    previewable: false,
  };
}

function errorMessage(error: unknown): string {
  const normalized = toAppError(error) as AppError;
  return normalized.message;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}
