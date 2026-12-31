import { FsNative, StoreNative } from "skills-manager-nsh-native";
import { join } from "path";
import type { MessageKey, Translate } from "../i18n";
import { loadAgentAdapters, projectSkillsRoot } from "./agents";
import { blockedReason, classifyEntry, deploymentAnomaly } from "./deployment-path";
import { skillRootPath } from "./library";
import { displayPath, nameKey, pathBaseName, pathKey } from "./paths";
import type {
  AgentAdapter,
  AgentDeploymentRecord,
  AgentRecord,
  AgentSummary,
  AppError,
  DeploymentAgent,
  DeploymentAnomaly,
  DeploymentCandidate,
  DeploymentDrawer,
  DeploymentReason,
  InstalledSkill,
  OperationSnapshot,
  PathInfo,
  SkillDeploymentPair,
  SkillDeploymentSummary,
} from "./types";

/** 从实际目录解析全部成员，包含未显示在工作区导航里的 Agent。 */
export function agentKeysForTargets(
  agents: readonly AgentSummary[],
  targets: readonly { rootPath: string; projectRoot: string | null }[],
): string[] {
  return agents.filter((agent) => targets.some((target) => {
    const root = target.projectRoot === null
      ? agent.skills_path
      : projectSkillsRoot(agent, target.projectRoot);
    return root !== null && pathKey(root) === pathKey(target.rootPath);
  })).map((agent) => agent.key);
}

/** 已有部署汇总提供技能库写操作涉及的 Agent。 */
export function agentKeysForSkills(
  deployments: Readonly<Record<string, readonly DeploymentAgent[]>>,
  skillIds: readonly string[],
): string[] {
  return [...new Set(skillIds.flatMap((id) => (deployments[id] ?? []).map((agent) => agent.key)))];
}

/** 在途任务的直接目录成员，加上待更新 Skill 当前已部署到的成员。 */
export function busyDeploymentAgents(
  operations: readonly OperationSnapshot[],
  deployments: Readonly<Record<string, readonly DeploymentAgent[]>>,
  updatingSkills: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set([
    ...operations.flatMap((operation) => operation.deploymentAgentKeys ?? []),
    ...agentKeysForSkills(deployments, [...updatingSkills]),
  ]);
}

const deployReasonKeys: Record<DeploymentReason, MessageKey> = {
  name_conflict: "agents.deploy.reason.nameConflict",
  name_taken: "agents.deploy.reason.nameTaken",
  file_conflict: "agents.deploy.reason.fileConflict",
  foreign_link: "agents.deploy.reason.foreignLink",
  dangling_link: "agents.deploy.reason.danglingLink",
  unreadable: "agents.deploy.reason.unreadable",
  special_file: "agents.deploy.reason.specialFile",
  skill_missing: "agents.deploy.skillMissing",
  paused: "agents.deploy.reason.paused",
};

export function deployReasonKey(reason: DeploymentReason): MessageKey {
  return deployReasonKeys[reason];
}

const anomalyKeys: Record<DeploymentAnomaly, MessageKey> = {
  deployment_missing: "agents.deploy.anomalyMissing",
  entry_differs: "agents.deploy.anomaly",
  skill_files_missing: "agents.deploy.skillMissing",
  unreadable: "agents.deploy.reason.unreadable",
};

export function deploymentAnomalyKey(anomaly: DeploymentAnomaly): MessageKey {
  return anomalyKeys[anomaly];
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
    case "link_not_dangling":
      return t("agents.cleanup.changed");
    case "agent_root_changed":
      return t("agents.cleanup.rootChanged");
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
        paths: failurePaths(error).join(", "),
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

interface CandidatePlan {
  skill: InstalledSkill;
  record: AgentDeploymentRecord | undefined;
  dirName: string;
  finalPath: string;
  sourcePath: string | null;
}

interface CandidateInput extends CandidatePlan {
  occupied: ReadonlyMap<string, string>;
  sourceInfo: PathInfo | undefined;
  finalInfo: PathInfo | undefined;
}

/** One library Skill as the deployment drawer shows it. */
function candidateFor(input: CandidateInput): DeploymentCandidate {
  const { skill, record, occupied, dirName, finalPath, sourcePath, sourceInfo, finalInfo } = input;
  const source =
    sourcePath === null ? undefined : { path: sourcePath, info: sourceInfo };
  const sourceOk =
    source !== undefined &&
    sourceInfo !== undefined &&
    sourceInfo.exists &&
    sourceInfo.isDir &&
    !sourceInfo.isLink;

  if (record !== undefined) {
    const anomaly = deploymentAnomaly(record.mode, classifyEntry(finalInfo, source), source);
    return {
      skill_id: skill.id,
      display_name: skill.displayName,
      state: "deployed",
      mode: record.mode,
      ...(anomaly !== undefined ? { anomaly } : {}),
    };
  }
  if (!sourceOk) {
    return {
      skill_id: skill.id,
      display_name: skill.displayName,
      state: "blocked",
      reason: "skill_missing",
      ...(sourcePath !== null ? { detail: displayPath(sourcePath) } : {}),
    };
  }
  const other = occupied.get(nameKey(dirName));
  if (other !== undefined) {
    return {
      skill_id: skill.id,
      display_name: skill.displayName,
      state: "blocked",
      reason: "name_taken",
      detail: other,
    };
  }
  const state = classifyEntry(finalInfo, source);
  if (state.kind === "missing") {
    return {
      skill_id: skill.id,
      display_name: skill.displayName,
      state: "available",
    };
  }
  const blocked = blockedReason(state);
  return {
    skill_id: skill.id,
    display_name: skill.displayName,
    state: "blocked",
    reason: blocked.reason,
    detail: blocked.detail ?? displayPath(finalPath),
  };
}

export interface DrawerSources {
  agent: AgentSummary;
  records: readonly AgentDeploymentRecord[];
  plans: readonly CandidatePlan[];
  root: string;
  info(path: string): PathInfo | undefined;
}

/** Builds the drawer view from records and already observed paths. */
export function buildDeploymentDrawer(input: DrawerSources): DeploymentDrawer {
  const { agent, records, plans, root, info } = input;
  const occupied = new Map(records.map((record) => [record.dirKey, record.skillId]));
  const candidates = plans.map((plan) =>
    candidateFor({
      ...plan,
      occupied,
      sourceInfo: plan.sourcePath === null ? undefined : info(plan.sourcePath),
      finalInfo: info(plan.finalPath),
    }),
  );
  return {
    agent_key: agent.key,
    root_path: displayPath(root),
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
  const [records, skills] = await Promise.all([
    StoreNative.deploymentsForRoot(root),
    StoreNative.skills(),
  ]);
  const plans = planCandidates(skills, records, root, dataDir);
  const paths = uniqueCandidatePaths(plans);
  const infos = paths.length === 0 ? [] : await FsNative.inspectPaths(paths);
  const byPath = new Map<string, PathInfo>();
  paths.forEach((path, index) => {
    const info = infos[index];
    if (info !== undefined) {
      byPath.set(path, info);
      const raw = info.error ?? info.linkError ?? info.canonicalError ?? info.targetError;
      if (raw !== null) {
        console.warn(`[deploy] inspect path=${JSON.stringify(path)} error=${JSON.stringify(raw)}`);
      }
    }
  });
  return buildDeploymentDrawer({
    agent,
    records,
    plans,
    root,
    info: (path) => byPath.get(path),
  });
}

export function planCandidates(
  skills: readonly InstalledSkill[],
  records: readonly AgentDeploymentRecord[],
  root: string,
  dataDir: string,
): CandidatePlan[] {
  const recordBySkill = new Map(records.map((record) => [record.skillId, record]));
  return [...skills].sort(compareSkills).map((skill) => {
    const record = recordBySkill.get(skill.id);
    const dirName = record?.dirName ?? pathBaseName(skill.rootRelpath);
    const finalPath = displayPath(join(root, dirName));
    let sourcePath: string | null = null;
    try {
      sourcePath = skillRootPath(dataDir, skill.rootRelpath);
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
  const byKey = compareStrings(nameKey(left.displayName), nameKey(right.displayName));
  return byKey !== 0 ? byKey : compareStrings(left.displayName, right.displayName);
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
  const adapterNames = new Map(adapters.map((adapter) => [adapter.key, adapter.displayName]));
  const customNames = new Map(records.map((record) => [record.key, record.displayName]));
  const grouped: SkillDeploymentSummary[] = [];
  for (const pair of pairs) {
    const displayName =
      adapterNames.get(pair.agentKey) ?? customNames.get(pair.agentKey) ?? pair.agentKey;
    const agent: DeploymentAgent = { key: pair.agentKey, display_name: displayName };
    const last = grouped[grouped.length - 1];
    if (last !== undefined && last.skill_id === pair.skillId) {
      last.agents.push(agent);
    } else {
      grouped.push({ skill_id: pair.skillId, agents: [agent] });
    }
  }
  return grouped;
}

/** Loads which Agents each Skill is recorded as deployed to. */
export async function loadDeploymentSummary(): Promise<SkillDeploymentSummary[]> {
  const [pairs, adapters, records] = await Promise.all([
    StoreNative.deploymentPairs(),
    loadAgentAdapters(),
    StoreNative.agentRecords(),
  ]);
  return groupDeploymentSummary(pairs, adapters, records);
}
