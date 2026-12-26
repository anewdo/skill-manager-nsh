import type { InstalledSkill, Preset } from "./types";

/** Resolves a Preset's members in its own order, leaving out Skills gone from the library. */
export function presetMemberSkills(
  preset: Preset,
  skills: readonly InstalledSkill[],
): InstalledSkill[] {
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const members: InstalledSkill[] = [];
  for (const id of preset.skill_ids) {
    const skill = byId.get(id);
    if (skill !== undefined) {
      members.push(skill);
    }
  }
  return members;
}

/** Filters Skills by name, path, source or description. */
export function filterPresetSkills(
  skills: readonly InstalledSkill[],
  query: string,
  descriptions: Readonly<Record<string, string>> = {},
): InstalledSkill[] {
  const term = query.trim().toLowerCase();
  if (term === "") {
    return [...skills];
  }
  return skills.filter((skill) => {
    const values = [
      skill.display_name,
      skill.root_relpath,
      skill.source?.source_key,
      skill.source?.repository,
      descriptions[skill.id],
    ];
    return values.some(
      (value) => value !== undefined && value.toLowerCase().includes(term),
    );
  });
}

export function presetEnabledForAgent(preset: Preset, agentKey: string): boolean {
  return preset.enabled_targets.some((target) =>
    target.agent_keys.includes(agentKey),
  );
}

export function presetIsEmpty(preset: Preset): boolean {
  return preset.skill_ids.length === 0;
}

/** Which Presets switched on for an Agent contain one Skill. */
export function presetCoverage(
  presets: readonly Preset[],
  agentKey: string,
  skillId: string,
): string[] {
  const names: string[] = [];
  for (const preset of presets) {
    if (!presetEnabledForAgent(preset, agentKey)) {
      continue;
    }
    if (preset.skill_ids.includes(skillId)) {
      names.push(preset.name);
    }
  }
  return names;
}
