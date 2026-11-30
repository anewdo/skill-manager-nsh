import type { AgentSummary } from "../lib/types";

/** The Agent the app shows: the current one while it stays visible, else the first visible. */
export function reconcileSelection(
  agents: readonly AgentSummary[],
  current: string | null,
): string | null {
  const visible = agents.filter((agent) => agent.visible);
  if (current !== null && visible.some((agent) => agent.key === current)) {
    return current;
  }
  return visible[0]?.key ?? null;
}
