import { join } from "path";
import type { MessageKey, Translate } from "../i18n";
import * as api from "./api";
import { loadAgentAdapters } from "./agents";
import { skillRootPath } from "./library";
import { displayPath, nameKey, pathBaseName, pathKey } from "./paths";
import type {
  AgentAdapter,
  AgentDeploymentRecord,
  AgentRecord,
  AgentSummary,
  AppError,
  DeploymentAgent,
  DeploymentCandidate,
  DeploymentDrawer,
  DeploymentReason,
  InstalledSkill,
  PathInfo,
  PendingInspection,
  SkillDeploymentPair,
  SkillDeploymentSummary,
} from "./types";

/** What a deployment name holds, judged without following a link. */
export type EntryState =
  | { kind: "missing" }
  | { kind: "link_to_skill" }
  | { kind: "link_elsewhere"; detail: string }
  | { kind: "dangling_link"; detail: string }
  | { kind: "real_directory" }
  | { kind: "file" }
  | { kind: "special" }
  | { kind: "unreadable"; message: string };

/** Classifies one deployment name under an Agent's Skills root. */
export function classifyEntry(
  info: PathInfo | undefined,
  source?: { path: string; info: PathInfo | undefined },
): EntryState {
  if (info === undefined) {
    return { kind: "unreadable", message: "the entry could not be inspected" };
  }
  if (info.error !== null) {
    return { kind: "unreadable", message: info.error };
  }
  if (!info.exists) {
    return { kind: "missing" };
  }
  if (info.is_link) {
    const detail = info.link_target ?? info.link_error ?? "the link target could not be read";
    if (source === undefined) {
      return { kind: "link_elsewhere", detail };
    }
    if (!info.target_exists) {
      if (info.target_error !== null) {
        return { kind: "unreadable", message: info.target_error };
      }
      return { kind: "dangling_link", detail };
    }
    const points = pointsToSkill(info, source);
    if (points === true) {
      return { kind: "link_to_skill" };
    }
    if (points === false) {
      return { kind: "link_elsewhere", detail };
    }
    return { kind: "unreadable", message: points.error };
  }
  if (info.is_dir) {
    return { kind: "real_directory" };
  }
  if (info.is_file) {
    return { kind: "file" };
  }
  return { kind: "special" };
}

function pointsToSkill(
  info: PathInfo,
  source: { path: string; info: PathInfo | undefined },
): true | false | { error: string } {
  const sourceCanonical = source.info?.canonical ?? null;
  if (info.canonical !== null && sourceCanonical !== null) {
    return pathKey(info.canonical) === pathKey(sourceCanonical);
  }
  if (info.link_target !== null) {
    return pathKey(info.link_target) === pathKey(source.path);
  }
  return { error: info.link_error ?? "the link target could not be read" };
}

const deployReasonKeys: Record<DeploymentReason, MessageKey> = {
  name_conflict: "agents.deploy.reason.nameConflict",
  name_taken: "agents.deploy.reason.nameTaken",
  file_conflict: "agents.deploy.reason.fileConflict",
  foreign_link: "agents.deploy.reason.foreignLink",
  dangling_link: "agents.deploy.reason.danglingLink",
  unreadable: "agents.deploy.reason.unreadable",
  special_file: "agents.deploy.reason.specialFile",
  skill_missing: "agents.deploy.reason.skillMissing",
  paused: "agents.deploy.reason.paused",
};

export function deployReasonKey(reason: DeploymentReason): MessageKey {
  return deployReasonKeys[reason];
}

/** A deployment refusal as one sentence in the language of the settings. */
export function deployFailureText(
  t: Translate,
  errorText: (error: AppError) => string,
  error: AppError,
): string {
  const reason =
    error.details !== null && typeof error.details === "object"
      ? (error.details as { reason?: unknown }).reason
      : undefined;
  switch (reason) {
    case "copy_modified":
      return t("agents.deploy.copyModified");
    case "name_conflict":
    case "name_taken":
    case "file_conflict":
    case "foreign_link":
    case "dangling_link":
    case "special_file":
      return t("agents.deploy.nameConflict");
    case "mode_conflict":
      return t("agents.deploy.modeConflict");
    case "deployment_paused":
      return t("agents.deploy.paused");
    case "overlaps_global":
      return t("agents.deploy.projectOverlap");
    case "scope_mismatch":
      return t("agents.deploy.scopeMismatch");
    case "baseline_missing":
    case "unreadable":
    case "skill_unreadable":
      return t("agents.deploy.unreadable");
    case "skill_missing":
      return t("agents.deploy.skillMissing");
    case "skill_invalid":
      return t("agents.deploy.skillInvalid");
    case "publish_failed":
    case "remove_failed":
      return t("agents.deploy.writeFailed");
    case "recovery_failed":
      return t("agents.deploy.recoveryFailed", {
        paths: failurePaths(error).join("、"),
      });
    default:
      return errorText(error);
  }
}

function failurePaths(error: AppError): string[] {
  const details = error.details as { path?: unknown; paths?: unknown } | null;
  if (details === null || typeof details !== "object") {
    return [];
  }
  if (Array.isArray(details.paths)) {
    return details.paths.filter((path): path is string => typeof path === "string");
  }
  if (typeof details.path === "string") {
    return [details.path];
  }
  return [];
}

/** The structured reason a blocked entry shows, with the detail worth naming. */
export function blockedReason(
  state: EntryState,
): { reason: DeploymentReason | ""; detail: string | null } {
  switch (state.kind) {
    case "missing":
      return { reason: "", detail: null };
    case "link_to_skill":
      return { reason: "name_conflict", detail: "link" };
    case "link_elsewhere":
      return { reason: "foreign_link", detail: state.detail };
    case "dangling_link":
      return { reason: "dangling_link", detail: state.detail };
    case "real_directory":
      return { reason: "name_conflict", detail: null };
    case "file":
      return { reason: "file_conflict", detail: null };
    case "special":
      return { reason: "special_file", detail: null };
    case "unreadable":
      return { reason: "unreadable", detail: state.message };
  }
}

interface CandidatePlan {
  skill: InstalledSkill;
  record: AgentDeploymentRecord | undefined;
  dirName: string;
  finalPath: string;
  sourcePath: string | null;
}

interface CandidateInput {
  skill: InstalledSkill;
  record: AgentDeploymentRecord | undefined;
  occupied: ReadonlyMap<string, string>;
  root: string;
  sourcePath: string | null;
  sourceInfo: PathInfo | undefined;
  finalInfo: PathInfo | undefined;
}

/** One library Skill as the deployment drawer shows it. */
export function candidateFor(input: CandidateInput): DeploymentCandidate {
  const { skill, record, occupied, root, sourcePath, sourceInfo, finalInfo } = input;
  const dirName = record?.dir_name ?? pathBaseName(skill.root_relpath);
  const finalPath = displayPath(join(root, dirName));
  const source =
    sourcePath === null ? undefined : { path: sourcePath, info: sourceInfo };
  const sourceOk =
    source !== undefined &&
    sourceInfo !== undefined &&
    sourceInfo.exists &&
    sourceInfo.is_dir &&
    !sourceInfo.is_link;

  if (record !== undefined) {
    let detail: string | undefined;
    if (source === undefined) {
      detail = "skill_files_missing";
    } else {
      const state = classifyEntry(finalInfo, source);
      if (
        (record.mode === "link" && state.kind === "link_to_skill") ||
        (record.mode === "copy" && state.kind === "real_directory")
      ) {
        detail = undefined;
      } else if (state.kind === "missing") {
        detail = "deployment_missing";
      } else {
        detail = blockedReason(state).detail ?? "entry_differs";
      }
    }
    return {
      skill_id: skill.id,
      display_name: skill.display_name,
      state: "deployed",
      mode: record.mode,
      ...(detail !== undefined ? { detail } : {}),
    };
  }
  if (!sourceOk) {
    return {
      skill_id: skill.id,
      display_name: skill.display_name,
      state: "blocked",
      reason: "skill_missing",
      ...(sourcePath !== null ? { detail: displayPath(sourcePath) } : {}),
    };
  }
  const other = occupied.get(nameKey(dirName));
  if (other !== undefined) {
    return {
      skill_id: skill.id,
      display_name: skill.display_name,
      state: "blocked",
      reason: "name_taken",
      detail: other,
    };
  }
  const state = classifyEntry(finalInfo, source);
  if (state.kind === "missing") {
    return {
      skill_id: skill.id,
      display_name: skill.display_name,
      state: "available",
    };
  }
  const blocked = blockedReason(state);
  return {
    skill_id: skill.id,
    display_name: skill.display_name,
    state: "blocked",
    reason: blocked.reason === "" ? "name_conflict" : blocked.reason,
    detail: blocked.detail ?? displayPath(finalPath),
  };
}

export interface DrawerSources {
  agent: AgentSummary;
  pending: PendingInspection | undefined;
  records: readonly AgentDeploymentRecord[];
  skills: readonly InstalledSkill[];
  dataDir: string;
  /** The Skills directory to deploy into; the Agent's global directory by default. */
  root?: string;
  info(path: string): PathInfo | undefined;
}

/** Builds the drawer view from records and already observed paths. */
export function buildDeploymentDrawer(input: DrawerSources): DeploymentDrawer {
  const { agent, pending, records, skills, dataDir, info } = input;
  const root = input.root ?? agent.skills_path;
  const occupied = new Map(records.map((record) => [record.dir_key, record.skill_id]));
  const candidates = planCandidates(skills, records, root, dataDir).map((plan) =>
    candidateFor({
      skill: plan.skill,
      record: plan.record,
      occupied,
      root,
      sourcePath: plan.sourcePath,
      sourceInfo: plan.sourcePath === null ? undefined : info(plan.sourcePath),
      finalInfo: info(plan.finalPath),
    }),
  );
  return {
    agent_key: agent.key,
    root_path: displayPath(root),
    paused: pending?.paused === true,
    notes: pending?.notes ?? [],
    candidates,
  };
}

/** Loads one Agent's deployment drawer from the library, records and disk. */
export async function loadDeploymentDrawer(input: {
  agent: AgentSummary;
  dataDir: string;
  /** The Skills directory to deploy into; the Agent's global directory by default. */
  root?: string;
}): Promise<DeploymentDrawer> {
  const { agent, dataDir } = input;
  const root = input.root ?? agent.skills_path;
  const [pending, records, skills] = await Promise.all([
    api.inspectPending([agent.key]),
    api.deploymentsForRoot(root),
    api.storeSkills(),
  ]);
  const paths = uniqueCandidatePaths(planCandidates(skills, records, root, dataDir));
  const infos = paths.length === 0 ? [] : await api.inspectPaths(paths);
  const byPath = new Map<string, PathInfo>();
  paths.forEach((path, index) => {
    const info = infos[index];
    if (info !== undefined) {
      byPath.set(path, info);
      const raw = info.error ?? info.link_error ?? info.canonical_error ?? info.target_error;
      if (raw !== null) {
        console.warn(`[deploy] inspect path=${JSON.stringify(path)} error=${JSON.stringify(raw)}`);
      }
    }
  });
  return buildDeploymentDrawer({
    agent,
    pending: pending[agent.key],
    records,
    skills,
    dataDir,
    root,
    info: (path) => byPath.get(path),
  });
}

function planCandidates(
  skills: readonly InstalledSkill[],
  records: readonly AgentDeploymentRecord[],
  root: string,
  dataDir: string,
): CandidatePlan[] {
  const recordBySkill = new Map(records.map((record) => [record.skill_id, record]));
  return [...skills].sort(compareSkills).map((skill) => {
    const record = recordBySkill.get(skill.id);
    const dirName = record?.dir_name ?? pathBaseName(skill.root_relpath);
    const finalPath = displayPath(join(root, dirName));
    let sourcePath: string | null = null;
    try {
      sourcePath = skillRootPath(dataDir, skill.root_relpath);
    } catch {
      sourcePath = null;
    }
    return { skill, record, dirName, finalPath, sourcePath };
  });
}

function uniqueCandidatePaths(plans: readonly CandidatePlan[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const plan of plans) {
    for (const path of [plan.finalPath, plan.sourcePath]) {
      if (path !== null && !seen.has(path)) {
        seen.add(path);
        paths.push(path);
      }
    }
  }
  return paths;
}

function compareSkills(left: InstalledSkill, right: InstalledSkill): number {
  const byKey = compareStrings(nameKey(left.display_name), nameKey(right.display_name));
  return byKey !== 0 ? byKey : compareStrings(left.display_name, right.display_name);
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

/** Groups deployment pairs into each Skill's Agent display names. */
export function groupDeploymentSummary(
  pairs: readonly SkillDeploymentPair[],
  adapters: readonly AgentAdapter[],
  records: readonly AgentRecord[],
): SkillDeploymentSummary[] {
  const adapterNames = new Map(adapters.map((adapter) => [adapter.key, adapter.display_name]));
  const customNames = new Map(records.map((record) => [record.key, record.display_name]));
  const grouped: SkillDeploymentSummary[] = [];
  for (const pair of pairs) {
    const displayName =
      adapterNames.get(pair.agent_key) ?? customNames.get(pair.agent_key) ?? pair.agent_key;
    const agent: DeploymentAgent = { key: pair.agent_key, display_name: displayName };
    const last = grouped[grouped.length - 1];
    if (last !== undefined && last.skill_id === pair.skill_id) {
      last.agents.push(agent);
    } else {
      grouped.push({ skill_id: pair.skill_id, agents: [agent] });
    }
  }
  return grouped;
}

/** Loads which Agents each Skill is recorded as deployed to. */
export async function loadDeploymentSummary(): Promise<SkillDeploymentSummary[]> {
  const [pairs, adapters, records] = await Promise.all([
    api.deploymentPairs(),
    loadAgentAdapters(),
    api.agentRecords(),
  ]);
  return groupDeploymentSummary(pairs, adapters, records);
}
