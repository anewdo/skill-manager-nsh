import { join } from "path";
import * as api from "./api";
import { appError, toAppError } from "./errors";
import { parseSkillManifest } from "./manifest";
import {
  directChildName,
  displayPath,
  joinHome,
  nameKey,
  normalizePath,
  pathKey,
} from "./paths";
import { readManifestDescription, readManifestPreview } from "./skill-file";
import type {
  AgentAdapter,
  AgentDirectoryEntry,
  AgentDirectorySnapshot,
  AgentRecord,
  AgentSkillPreview,
  AgentSummary,
  AppError,
  InstalledSkill,
  PathInfo,
  PendingInspection,
  Settings,
} from "./types";

const MAX_ENTRIES = 4096;
const BACKUP_PREFIX = ".skills-manager-backup-";
const STAGING_PREFIX = ".skills-manager-staging-";

let adaptersPromise: Promise<AgentAdapter[]> | null = null;

/** Loads the built-in Agent adapter table once. */
export function loadAgentAdapters(): Promise<AgentAdapter[]> {
  if (adaptersPromise === null) {
    adaptersPromise = api.agentAdapters().catch((error) => {
      adaptersPromise = null;
      throw error;
    });
  }
  return adaptersPromise;
}

/** Combines the adapter table, custom records, settings and detection into Agent rows. */
export async function computeAgentSummaries(input: {
  adapters: AgentAdapter[];
  records: AgentRecord[];
  settings: Settings;
  home: string;
  pending: Record<string, PendingInspection>;
}): Promise<AgentSummary[]> {
  const hidden = new Set(input.settings.hidden_agents);
  const builtinKeys = new Set(input.adapters.map((adapter) => adapter.key));
  const agents: AgentSummary[] = [];

  for (const adapter of input.adapters) {
    agents.push({
      key: adapter.key,
      display_name: adapter.display_name,
      is_custom: false,
      detected: false,
      visible: !hidden.has(adapter.key),
      main_path: joinHome(input.home, adapter.detection_dir),
      skills_path: joinHome(input.home, adapter.skills_dir),
      project_skills_path: adapter.project_skills_dir || null,
      path_exists: false,
      deploy_paused: false,
      deploy_notes: [],
    });
  }

  const custom = input.records
    .filter((record) => !builtinKeys.has(record.key))
    .slice()
    .sort((left, right) => {
      const byName = compareStrings(left.display_name.toLowerCase(), right.display_name.toLowerCase());
      return byName !== 0 ? byName : compareStrings(left.key, right.key);
    });
  for (const record of custom) {
    agents.push({
      key: record.key,
      display_name: record.display_name,
      is_custom: true,
      detected: true,
      visible: !hidden.has(record.key),
      main_path: record.global_skills_path,
      skills_path: record.global_skills_path,
      project_skills_path: record.project_skills_path,
      path_exists: false,
      deploy_paused: false,
      deploy_notes: [],
    });
  }

  const order = input.settings.agent_order;
  const ranked = agents
    .map((agent, index) => {
      const position = order.indexOf(agent.key);
      return {
        agent,
        index,
        rank: position === -1 ? Number.MAX_SAFE_INTEGER : position,
      };
    })
    .sort((left, right) => (left.rank !== right.rank ? left.rank - right.rank : left.index - right.index));

  const paths: string[] = [];
  for (const { agent } of ranked) {
    paths.push(agent.main_path, agent.skills_path);
  }
  const infos = await api.inspectPaths(paths);
  ranked.forEach(({ agent }, index) => {
    const pending = input.pending[agent.key];
    if (pending !== undefined) {
      agent.deploy_paused = pending.paused;
      agent.deploy_notes = pending.notes;
    }
    if (!agent.is_custom) {
      agent.detected = infos[index * 2]?.target_exists === true;
    }
    agent.path_exists = infos[index * 2 + 1]?.target_is_dir === true;
  });

  return ranked.map((entry) => entry.agent);
}

/** Reads one Agent's main Skills directory without creating or modifying anything. */
export async function scanAgentDirectory(input: {
  agent: AgentSummary;
  skills: InstalledSkill[];
  dataDir: string;
}): Promise<AgentDirectorySnapshot> {
  const root = input.agent.skills_path;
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

  const [rootInfo] = await api.inspectPaths([root]);
  if (rootInfo === undefined || !rootInfo.target_exists) {
    if (rootInfo?.error != null) {
      snapshot.error = appError("IO", rootInfo.error);
    }
    return snapshot;
  }
  snapshot.exists = true;
  if (!rootInfo.target_is_dir) {
    snapshot.error = appError("IO", `${root} is not a directory`);
    return snapshot;
  }

  let names: string[];
  try {
    names = await api.listDirectory(root);
  } catch (error) {
    snapshot.error = appError("IO", errorMessage(error));
    return snapshot;
  }

  const skillNames = new Map<string, string>();
  const managedSources = new Map<string, "skills_sh" | "import">();
  const libraryRoots: string[] = [];
  for (const skill of input.skills) {
    skillNames.set(skill.id, skill.display_name);
    const fromMarketplace =
      skill.source !== null &&
      (skill.source.marketplace_skill_id !== undefined ||
        skill.source.source_type === "well_known");
    managedSources.set(skill.id, fromMarketplace ? "skills_sh" : "import");
    libraryRoots.push(join(input.dataDir, "skills", ...skill.root_relpath.split("/")));
  }

  const entryPaths = names.map((name) => displayPath(join(root, name)));
  const inspected = await api.inspectPaths([...entryPaths, ...libraryRoots]);
  const entryInfos = inspected.slice(0, entryPaths.length);
  const libraryInfos = inspected.slice(entryPaths.length);

  const libraryPaths = new Map<string, { skillId: string; displayName: string }>();
  input.skills.forEach((skill, index) => {
    const info = libraryInfos[index];
    const resolved = info?.canonical ?? normalizePath(libraryRoots[index]);
    libraryPaths.set(pathKey(resolved), {
      skillId: skill.id,
      displayName: skill.display_name,
    });
  });

  const deployments = new Map<string, { skill_id: string }>();
  for (const deployment of await api.deploymentsForRoot(root)) {
    deployments.set(deployment.dir_key, deployment);
  }

  for (let index = 0; index < names.length; index += 1) {
    if (snapshot.entries.length >= MAX_ENTRIES) {
      snapshot.truncated = true;
      break;
    }
    const name = names[index];
    if (name.startsWith(BACKUP_PREFIX) || name.startsWith(STAGING_PREFIX)) {
      continue;
    }
    const entryPath = entryPaths[index];
    const found = await classifyEntry(
      name,
      entryPath,
      entryInfos[index],
      libraryPaths,
      skillNames,
      managedSources,
      deployments,
    );
    const remaining = MAX_ENTRIES - snapshot.entries.length;
    if (found.length > remaining) {
      snapshot.entries.push(...found.slice(0, remaining));
      snapshot.truncated = true;
    } else {
      snapshot.entries.push(...found);
    }
    if (snapshot.truncated) {
      break;
    }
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
}): Promise<AgentSkillPreview> {
  const root = input.agent.skills_path;
  const name = directChildName(root, input.entryPath);
  if (name === null) {
    throw appError("UNSAFE_PATH", "entry path is outside the Agent's Skills directory");
  }
  const candidate = normalizePath(input.entryPath);
  const [info] = await api.inspectPaths([candidate]);
  if (info === undefined || !info.exists) {
    throw appError("IO", info?.error ?? "entry path does not exist");
  }
  if (info.is_link) {
    if (!info.target_is_dir) {
      throw appError("NOT_FOUND", "the linked Skill directory is unavailable");
    }
  } else if (!info.is_dir) {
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

async function classifyEntry(
  name: string,
  entryPath: string,
  info: PathInfo | undefined,
  libraryPaths: Map<string, { skillId: string; displayName: string }>,
  skillNames: Map<string, string>,
  managedSources: Map<string, "skills_sh" | "import">,
  deployments: Map<string, { skill_id: string }>,
): Promise<AgentDirectoryEntry[]> {
  let entries: AgentDirectoryEntry[];
  if (info === undefined || info.error !== null) {
    entries = [errorEntry(name, entryPath, info?.error ?? "entry could not be inspected")];
  } else if (!info.exists) {
    entries = [errorEntry(name, entryPath, "entry was not found")];
  } else if (info.is_link) {
    const entry = baseEntry(name, entryPath);
    entry.detail = info.link_target ?? info.link_error ?? undefined;
    if (info.canonical !== null) {
      const match = libraryPaths.get(pathKey(info.canonical));
      if (match !== undefined) {
        entry.kind = "library_link";
        entry.skill_id = match.skillId;
        entry.display_name = match.displayName;
      } else {
        entry.kind = "external_link";
      }
    } else if (info.dangling) {
      entry.kind = "dangling_link";
    } else if (info.canonical_error !== null) {
      entry.detail = info.canonical_error;
    }
    entry.previewable = entry.kind === "library_link" || entry.kind === "external_link";
    if (entry.previewable) {
      entry.description = (await readManifestDescription(entryPath)) ?? undefined;
    }
    entries = [entry];
  } else if (info.is_dir) {
    const description = await readManifestDescription(entryPath);
    if (description === null) {
      entries = [];
    } else {
      const entry = baseEntry(name, entryPath);
      entry.kind = "skill";
      entry.previewable = true;
      entry.description = description;
      entries = [entry];
    }
  } else if (info.is_file) {
    const entry = baseEntry(name, entryPath);
    entry.kind = "file";
    entries = [entry];
  } else {
    entries = [errorEntry(name, entryPath, "unsupported file type")];
  }

  for (const entry of entries) {
    const deployment = deployments.get(nameKey(entry.name));
    if (deployment !== undefined) {
      entry.managed = true;
      entry.managed_source = managedSources.get(deployment.skill_id) ?? "import";
      entry.skill_id = deployment.skill_id;
      const displayName = skillNames.get(deployment.skill_id);
      if (displayName !== undefined) {
        entry.display_name = displayName;
      }
    }
  }
  return entries;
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

function errorEntry(name: string, path: string, detail: string): AgentDirectoryEntry {
  const entry = baseEntry(name, path);
  entry.detail = detail;
  return entry;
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
