import { pathKey } from "./paths";
import type { DeployScope, InstalledSkill, Preset, PresetTarget } from "./types";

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

/** One Agent's Skills directory to compare Preset Targets against. */
export interface PresetTargetRef {
  agentKey: string;
  scope: DeployScope;
  /** The comparison key of the target's Skills directory, already normalized. */
  rootKey: string;
}

function matchesTarget(target: PresetTarget, ref: PresetTargetRef): boolean {
  return (
    target.scope === ref.scope &&
    target.agent_keys.includes(ref.agentKey) &&
    pathKey(target.root_path) === ref.rootKey
  );
}

export function isPresetEnabledForTarget(preset: Preset, target: PresetTargetRef): boolean {
  return preset.enabled_targets.some((enabled) => matchesTarget(enabled, target));
}

export function presetIsEmpty(preset: Preset): boolean {
  return preset.skill_ids.length === 0;
}

/** Which Presets switched on for one Target contain one Skill. */
export function presetCoverage(
  presets: readonly Preset[],
  target: PresetTargetRef,
  skillId: string,
): string[] {
  return presets
    .filter(
      (preset) =>
        isPresetEnabledForTarget(preset, target) && preset.skill_ids.includes(skillId),
    )
    .map((preset) => preset.name);
}
