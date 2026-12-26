import type { InstalledSkill } from "../../lib/types";

/** One library Skill in the Preset drawer with its membership state. */
export interface PresetDrawerRow {
  skill: InstalledSkill;
  included: boolean;
  pending: boolean;
}

export function presetDrawerRows(
  skills: readonly InstalledSkill[],
  memberIds: ReadonlySet<string>,
  optimistic: Readonly<Record<string, boolean>>,
  pending: ReadonlySet<string>,
): PresetDrawerRow[] {
  return skills.map((skill) => ({
    skill,
    included: optimistic[skill.id] ?? memberIds.has(skill.id),
    pending: pending.has(skill.id),
  }));
}
