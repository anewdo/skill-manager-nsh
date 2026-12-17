import type {
  AgentDirectoryEntry,
  AgentDirectorySnapshot,
  AgentSummary,
} from "../../lib/types";

/** The latest snapshot found under each Agent's stable key. */
export type AgentScans = Readonly<Record<string, AgentDirectorySnapshot>>;

export function agentByKey(
  agents: readonly AgentSummary[],
  key: string | null,
): AgentSummary | null {
  if (key === null) {
    return null;
  }
  return agents.find((agent) => agent.key === key) ?? null;
}

/** Replaces one Agent's snapshot, leaving every other Agent's object untouched. */
export function applySnapshot(scans: AgentScans, snapshot: AgentDirectorySnapshot): AgentScans {
  return { ...scans, [snapshot.agent_key]: snapshot };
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
