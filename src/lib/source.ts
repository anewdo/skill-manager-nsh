import type { InstalledSkill, SkillSource } from "./types";

/** 市场身份优先，解析目录前后可使用同一缓存键；显式引用只使用目录身份。 */
export function sourceIdentityKeys(source: SkillSource): string[] {
  if (source.sourceType !== "github") {
    return [source.sourceKey];
  }
  const keys: string[] = [];
  if (source.gitRef == null && source.marketplaceSkillId != null) {
    keys.push(`marketplace:${source.repository}/${source.marketplaceSkillId}`);
  }
  if (source.subpath != null) {
    keys.push(`root:${source.sourceKey}`);
  }
  return keys;
}

export function installedSourceIndex(
  skills: readonly InstalledSkill[],
): Map<string, InstalledSkill> {
  const index = new Map<string, InstalledSkill>();
  for (const skill of skills) {
    if (skill.source !== null) {
      for (const key of sourceIdentityKeys(skill.source)) {
        index.set(key, skill);
      }
    }
  }
  return index;
}

export function findInstalledSource(
  index: ReadonlyMap<string, InstalledSkill>,
  source: SkillSource,
): InstalledSkill | null {
  for (const key of sourceIdentityKeys(source)) {
    const skill = index.get(key);
    if (skill !== undefined) return skill;
  }
  return null;
}
