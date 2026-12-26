import { normalizeUpdateCheckInterval } from "./settings";
import type { InstalledSkill } from "./types";

const HOUR_MS = 60 * 60 * 1000;

/** One Skill's session-local scheduling state, kept alongside the persisted check time. */
export interface UpdateCheckAttempt {
  /** The latest check time recorded or attempted for the Skill in this session. */
  checkedAt: number | null;
  /** The earliest time the Skill may be attempted again after a failure. */
  retryAt: number | null;
  /** The latest attempt time in this session, used to order due Skills fairly. */
  lastAttemptAt: number | null;
}

export interface UpdateCheckPlan {
  /** Remote Skills due now, oldest first. */
  ids: string[];
  /** The next time a remote Skill becomes due, or null when no remote Skill exists. */
  nextAt: number | null;
}

function hasRemoteSource(skill: InstalledSkill): boolean {
  return (
    skill.source !== null &&
    (skill.source.source_type === "github" || skill.source.source_type === "well_known")
  );
}

function checkedAtFor(
  skill: InstalledSkill,
  attempt: UpdateCheckAttempt | undefined,
): number | null {
  const recorded = skill.update_checked_at;
  const session = attempt?.checkedAt ?? null;
  if (recorded === null) {
    return session;
  }
  if (session === null) {
    return recorded;
  }
  return Math.max(recorded, session);
}

function dueAtFor(
  skill: InstalledSkill,
  intervalMs: number,
  now: number,
  attempt: UpdateCheckAttempt | undefined,
  notBefore: number | null,
): { dueAt: number; checkedAt: number | null } | null {
  if (!hasRemoteSource(skill)) {
    return null;
  }
  const checkedAt = checkedAtFor(skill, attempt);
  const baseDue = checkedAt === null ? now : checkedAt + intervalMs;
  return {
    dueAt: Math.max(baseDue, attempt?.retryAt ?? 0, notBefore ?? 0),
    checkedAt,
  };
}

/** Selects due Skills and computes when the next one becomes due. */
export function planUpdateChecks(
  skills: readonly InstalledSkill[],
  intervalHours: number,
  now: number,
  attempts: ReadonlyMap<string, UpdateCheckAttempt> = new Map(),
  notBefore: number | null = null,
): UpdateCheckPlan {
  const intervalMs = normalizeUpdateCheckInterval(intervalHours) * HOUR_MS;
  const due: { id: string; attemptedAt: number; name: string }[] = [];
  let nextAt: number | null = null;
  for (const skill of skills) {
    const attempt = attempts.get(skill.id);
    const schedule = dueAtFor(skill, intervalMs, now, attempt, notBefore);
    if (schedule === null) {
      continue;
    }
    if (schedule.dueAt <= now) {
      due.push({
        id: skill.id,
        attemptedAt: attempt?.lastAttemptAt ?? schedule.checkedAt ?? 0,
        name: skill.display_name,
      });
    } else if (nextAt === null || schedule.dueAt < nextAt) {
      nextAt = schedule.dueAt;
    }
  }
  due.sort(
    (left, right) =>
      left.attemptedAt - right.attemptedAt || left.name.localeCompare(right.name),
  );
  return { ids: due.map((item) => item.id), nextAt };
}

/** The remote Skills whose stored check is missing or older than the interval, oldest first. */
export function dueUpdateCheckIds(
  skills: readonly InstalledSkill[],
  intervalHours: number,
  now: number,
): string[] {
  return planUpdateChecks(skills, intervalHours, now).ids;
}
