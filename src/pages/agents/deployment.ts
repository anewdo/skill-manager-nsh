import type {
  DeployMode,
  DeploymentCandidate,
  DeploymentReason,
  DeploymentOutcome,
} from "../../lib/types";

/** One deployment switch: what it shows, whether it takes presses, and why not. */
export interface SwitchState {
  checked: boolean;
  disabled: boolean;
  reason: DeploymentReason | null;
}

export function candidateKey(targetKey: string, skillId: string): string {
  return `${targetKey}::${skillId}`;
}

export function filterCandidates(
  candidates: readonly DeploymentCandidate[],
  query: string,
): DeploymentCandidate[] {
  const term = query.trim().toLowerCase();
  if (term === "") {
    return [...candidates];
  }
  return candidates.filter(
    (candidate) =>
      candidate.display_name.toLowerCase().includes(term) ||
      candidate.skill_id.toLowerCase().includes(term) ||
      (candidate.detail?.toLowerCase().includes(term) ?? false),
  );
}

/**
 * The switch of one row.
 *
 * A press shows at once (`optimistic`), so a pending row is locked in the value
 * the user chose. A paused Agent closes every write; an entry the app does not
 * manage stays off and names the reason.
 */
export function switchState(
  candidate: DeploymentCandidate,
  optimistic: boolean | undefined,
  pending: boolean,
  paused: boolean,
): SwitchState {
  const checked = optimistic ?? candidate.state === "deployed";
  if (pending) {
    return { checked, disabled: true, reason: null };
  }
  if (paused) {
    return { checked, disabled: true, reason: "paused" };
  }
  if (candidate.state === "blocked") {
    return {
      checked,
      disabled: true,
      reason: candidate.reason ?? "name_conflict",
    };
  }
  return { checked, disabled: false, reason: null };
}

/** The mode a row shows: its deployment's mode, its own choice, then the default. */
export function effectiveMode(
  candidate: DeploymentCandidate,
  override: DeployMode | undefined,
  defaultMode: DeployMode,
): DeployMode {
  return candidate.mode ?? override ?? defaultMode;
}

/** What one drawer row shows, kept in the list's data rather than row state. */
export interface DeploymentRowView {
  key: string;
  candidate: DeploymentCandidate;
  switch: SwitchState;
  mode: DeployMode;
  modeDisabled: boolean;
  /** The enabled Presets covering this Skill for the target, when any. */
  presetNote?: string | null;
}

export function rowsFor(
  candidates: readonly DeploymentCandidate[],
  targetKey: string,
  optimistic: Readonly<Record<string, boolean>>,
  modeOverrides: Readonly<Record<string, DeployMode>>,
  pending: ReadonlySet<string>,
  paused: boolean,
  defaultMode: DeployMode,
): DeploymentRowView[] {
  return candidates.map((candidate) => {
    const key = candidateKey(targetKey, candidate.skill_id);
    return {
      key,
      candidate,
      switch: switchState(candidate, optimistic[key], pending.has(key), paused),
      mode: effectiveMode(candidate, modeOverrides[key], defaultMode),
      modeDisabled:
        pending.has(key) ||
        paused ||
        candidate.state === "blocked" ||
        candidate.state === "deployed",
    };
  });
}

/** Keeps the row's own value until a fresh snapshot replaces it. */
export function setOptimistic(
  values: Readonly<Record<string, boolean>>,
  key: string,
  value: boolean,
): Record<string, boolean> {
  return { ...values, [key]: value };
}

/** A failed write drops only its own row back to the snapshot. */
export function clearOptimistic(
  values: Readonly<Record<string, boolean>>,
  key: string,
): Record<string, boolean> {
  const next = { ...values };
  delete next[key];
  return next;
}

/** Drops a target's settled values; a row still writing keeps its own. */
export function clearTargetOptimistic(
  values: Readonly<Record<string, boolean>>,
  targetKey: string,
  pending: ReadonlySet<string>,
): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!key.startsWith(`${targetKey}::`) || pending.has(key)) {
      next[key] = value;
    }
  }
  return next;
}

/** Keeps the row's chosen deployment mode across deploying and retracting. */
export function setModeOverride(
  values: Readonly<Record<string, DeployMode>>,
  key: string,
  value: DeployMode,
): Record<string, DeployMode> {
  return { ...values, [key]: value };
}

/** Applies a committed outcome to the cached drawer before the next read. */
export function applyOutcome(
  candidates: readonly DeploymentCandidate[],
  outcome: DeploymentOutcome,
): DeploymentCandidate[] {
  return candidates.map((candidate) =>
    candidate.skill_id === outcome.skillId
      ? {
          ...candidate,
          state: outcome.enabled ? "deployed" : "available",
          mode: outcome.enabled ? (outcome.mode ?? undefined) : undefined,
          reason: undefined,
          detail: undefined,
        }
      : candidate,
  );
}
