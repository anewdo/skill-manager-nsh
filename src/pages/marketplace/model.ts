import type { MarketplaceSkill } from "../../lib/types";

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
  return skills.filter((skill) => skill.lineage.sourceType === filter);
}

/** The GitHub owner of a Marketplace Entry; null for sources without one. */
export function githubOwner(entry: MarketplaceSkill): string | null {
  if (entry.lineage.sourceType !== "github") {
    return null;
  }
  const owner = entry.source.split("/")[0];
  return owner || null;
}

/** Where a Marketplace Entry stands for the user: what its install button says and does. */
export type EntryStatus = "available" | "queued" | "installing" | "installed";
