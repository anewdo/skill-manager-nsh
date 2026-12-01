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
    entry.relative_path,
  ];
  return values.some((value) => value !== undefined && value.toLowerCase().includes(term));
}

export function filterEntries(
  entries: readonly AgentDirectoryEntry[],
  query: string,
): AgentDirectoryEntry[] {
  const term = query.trim().toLowerCase();
  return entries.filter((entry) => matchesQuery(entry, term));
}
