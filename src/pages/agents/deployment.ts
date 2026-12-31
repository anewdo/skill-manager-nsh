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

export interface DeploymentChoice {
  next: boolean;
  mode: DeployMode;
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
  modeChoices: Readonly<Record<string, DeployMode>>,
  pending: Readonly<Record<string, DeploymentChoice>>,
  updatingSkills: ReadonlySet<string>,
  paused: boolean,
  defaultMode: DeployMode,
  validating: boolean,
): DeploymentRowView[] {
  return candidates.map((candidate) => {
    const key = candidateKey(targetKey, candidate.skill_id);
    const choice = pending[key];
    const writing = choice !== undefined || updatingSkills.has(candidate.skill_id);
    const state = switchState(candidate, choice?.next, writing, paused);
    return {
      key,
      candidate,
      switch: { ...state, disabled: state.disabled || validating },
      mode: choice?.mode ?? effectiveMode(candidate, modeChoices[key], defaultMode),
      modeDisabled:
        writing ||
        validating ||
        paused ||
        candidate.state === "blocked" ||
        candidate.state === "deployed",
    };
  });
}

/** 只更新已提交的行，其余在途行继续使用自己的请求状态。 */
export function applyOutcome(
  candidates: readonly DeploymentCandidate[],
  outcome: DeploymentOutcome,
): DeploymentCandidate[] {
  return candidates.map((candidate) => candidate.skill_id === outcome.skillId
    ? { ...candidate, state: outcome.enabled ? "deployed" : "available",
      mode: outcome.enabled ? outcome.mode ?? undefined : undefined, reason: undefined, detail: undefined, anomaly: undefined }
    : candidate);
}
