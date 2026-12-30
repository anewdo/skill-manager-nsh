import type { InstalledSkill, SkillSource } from "../../lib/types";

export type ViewMode = "list" | "card";

export const viewModes: ViewMode[] = ["list", "card"];

export type StatusFilter = "all" | "clean" | "modified" | "missing" | "update_available";

export const statusFilters: StatusFilter[] = [
  "all",
  "clean",
  "modified",
  "missing",
  "update_available",
];

export function isUpdateAvailable(skill: InstalledSkill): boolean {
  return skill.updateState === "available";
}

export function matchesFilter(skill: InstalledSkill, filter: StatusFilter): boolean {
  if (filter === "all") {
    return true;
  }
  if (filter === "update_available") {
    return isUpdateAvailable(skill);
  }
  return skill.localState === filter;
}

function matchesQuery(skill: InstalledSkill, term: string): boolean {
  if (term === "") {
    return true;
  }
  const values = [
    skill.displayName,
    skill.rootRelpath,
    skill.source?.sourceKey,
    skill.source?.repository,
    skill.source?.gitRef,
    skill.source?.subpath,
    skill.source?.path,
  ];
  return values.some((value) => value != null && value.toLowerCase().includes(term));
}

export function filterSkills(
  skills: readonly InstalledSkill[],
  query: string,
  filter: StatusFilter,
): InstalledSkill[] {
  const term = query.trim().toLowerCase();
  return skills.filter((skill) => matchesFilter(skill, filter) && matchesQuery(skill, term));
}

/** How many skills each filter shows, counted from the whole library. */
export function filterCounts(skills: readonly InstalledSkill[]): Record<StatusFilter, number> {
  const counts: Record<StatusFilter, number> = {
    all: skills.length,
    clean: 0,
    modified: 0,
    missing: 0,
    update_available: 0,
  };
  for (const skill of skills) {
    if (skill.localState !== "unknown") {
      counts[skill.localState] += 1;
    }
    if (isUpdateAvailable(skill)) {
      counts.update_available += 1;
    }
  }
  return counts;
}

export function selectedSkills(
  skills: readonly InstalledSkill[],
  selected: ReadonlySet<string>,
): InstalledSkill[] {
  return skills.filter((skill) => selected.has(skill.id));
}

export function allSelected(visibleIds: string[], selected: ReadonlySet<string>): boolean {
  return visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));
}

export function someSelected(visibleIds: string[], selected: ReadonlySet<string>): boolean {
  return !allSelected(visibleIds, selected) && visibleIds.some((id) => selected.has(id));
}

export function skillById(
  skills: readonly InstalledSkill[],
  id: string | null,
): InstalledSkill | null {
  if (!id) {
    return null;
  }
  return skills.find((skill) => skill.id === id) ?? null;
}

/** Whether a source can be checked or updated remotely. */
export function hasRemoteSource(source: SkillSource | null): boolean {
  return (
    source !== null &&
    (source.sourceType === "github" || source.sourceType === "well_known")
  );
}

/** Where a skill came from, in short; empty for a skill without a source. */
export function sourceLabel(source: SkillSource | null): string {
  if (source === null) {
    return "";
  }
  if (source.sourceType === "folder" || source.sourceType === "zip") {
    if (source.path == null) {
      return source.sourceKey;
    }
    if (source.sourceType === "zip" && source.subpath && source.subpath !== ".") {
      return `${source.path}!/${source.subpath}`;
    }
    return source.path;
  }
  return source.repository ?? source.sourceKey;
}

/** The card view's column count for the window's width in points. */
export function cardColumnsFor(width: number): number {
  if (width >= 1400) {
    return 4;
  }
  if (width >= 1024) {
    return 3;
  }
  return 2;
}
