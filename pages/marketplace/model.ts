import type { InstalledSkill, MarketplaceSkill } from "../../lib/types";

export const SEARCH_LIMIT = 60;

export type SourceFilter = "all" | "github" | "well_known";

export const sourceFilters: SourceFilter[] = ["all", "github", "well_known"];

export function filterBySource(
  skills: readonly MarketplaceSkill[],
  filter: SourceFilter,
): MarketplaceSkill[] {
  if (filter === "all") {
    return [...skills];
  }
  return skills.filter((skill) => skill.lineage.source_type === filter);
}

/** The GitHub owner of a Marketplace Entry; null for sources without one. */
export function githubOwner(entry: MarketplaceSkill): string | null {
  if (entry.lineage.source_type !== "github") {
    return null;
  }
  const owner = entry.source.split("/")[0];
  return owner || null;
}

/** The lineage keys of the Installed Skills whose files still exist. */
export function installedLineages(skills: readonly InstalledSkill[]): Set<string> {
  const keys = new Set<string>();
  for (const skill of skills) {
    if (
      skill.source &&
      (skill.source.source_type === "github" || skill.source.source_type === "well_known") &&
      skill.local_state !== "missing"
    ) {
      keys.add(skill.source.source_key);
      if (skill.source.marketplace_skill_id !== undefined) {
        keys.add(`github:${skill.source.repository}/${skill.source.marketplace_skill_id}`);
      }
    }
  }
  return keys;
}

/** Where a Marketplace Entry stands for the user: what its install button says and does. */
export type EntryStatus = "available" | "queued" | "installing" | "installed";
