import type { MarketplaceSkill } from "../../lib/types";

export const SEARCH_LIMIT = 60;

export type SourceFilter = "all" | "github" | "well_known";

export const sourceFilters: SourceFilter[] = ["all", "github", "well_known"];

export function marketplaceDetailUrl(entry: MarketplaceSkill): string | null {
  const type = entry.lineage.sourceType;
  if (type !== "github" && type !== "well_known") return null;
  const source = entry.source.split("/");
  if (source.length !== (type === "github" ? 2 : 1)) return null;
  const segments = [...source, entry.skill_id];
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return `https://www.skills.sh/${type === "well_known" ? "site/" : ""}${segments.map(encodeURIComponent).join("/")}`;
}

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
