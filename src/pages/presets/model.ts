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
  optimistic: { skillId: string; included: boolean } | undefined,
  pending: ReadonlySet<string>,
  busy: boolean,
): PresetDrawerRow[] {
  return skills.map((skill) => ({
    skill,
    included: optimistic?.skillId === skill.id ? optimistic.included : memberIds.has(skill.id),
    pending: busy || pending.has(skill.id),
  }));
}
