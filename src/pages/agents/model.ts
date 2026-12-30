import type {
  AgentDirectoryEntry,
  AgentSummary,
  DeployScope,
} from "../../lib/types";
import { projectSkillsRoot } from "../../lib/agents";
import { pathKey } from "../../lib/paths";

export interface WorkspaceGroup {
  key: string;
  root: string | null;
  members: AgentSummary[];
}

export function workspaceTargetKey(scope: DeployScope, root: string): string {
  return `${scope}|${pathKey(root)}`;
}

/** 按可见 Agent 的顺序聚合当前作用域中的目录，无法解析项目目录的 Agent 单独保留。 */
export function workspaceGroups(
  agents: readonly AgentSummary[],
  scope: DeployScope,
  projectRoot: string | null,
): WorkspaceGroup[] {
  const groups = new Map<string, WorkspaceGroup>();
  for (const agent of agents) {
    if (!agent.visible) {
      continue;
    }
    const root = scope === "global"
      ? agent.skills_path
      : projectRoot === null ? null : projectSkillsRoot(agent, projectRoot);
    const key = root === null
      ? `${scope}|unavailable|${agent.key}`
      : workspaceTargetKey(scope, root);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { key, root, members: [agent] });
    } else {
      group.members.push(agent);
    }
  }
  return [...groups.values()];
}

export function agentByKey(
  agents: readonly AgentSummary[],
  key: string | null,
): AgentSummary | null {
  if (key === null) {
    return null;
  }
  return agents.find((agent) => agent.key === key) ?? null;
}

function matchesQuery(entry: AgentDirectoryEntry, term: string): boolean {
  if (term === "") {
    return true;
  }
  const values = [
    entry.name,
    entry.display_name,
    entry.description,
    entry.skill_id,
    entry.detail,
    entry.path,
  ];
  return values.some((value) => value !== undefined && value.toLowerCase().includes(term));
}

export function filterEntries(
  entries: readonly AgentDirectoryEntry[],
  query: string,
): AgentDirectoryEntry[] {
  const term = query.trim().toLowerCase();
  const matched = entries.filter((entry) => matchesQuery(entry, term));
  // App-managed Skills come first; each group keeps the scan's name order.
  return [
    ...matched.filter((entry) => entry.managed),
    ...matched.filter((entry) => !entry.managed),
  ];
}

/** How many Skill folders the scan found, and how many of them the app manages.
 * A link into an available Skill directory holds one just like a real folder. */
export function countSkills(entries: readonly AgentDirectoryEntry[]): {
  total: number;
  managed: number;
} {
  let total = 0;
  let managed = 0;
  for (const entry of entries) {
    const isSkill =
      entry.kind === "skill" ||
      entry.kind === "library_link" ||
      entry.kind === "external_link";
    if (!isSkill) {
      continue;
    }
    total += 1;
    if (entry.managed) {
      managed += 1;
    }
  }
  return { total, managed };
}
