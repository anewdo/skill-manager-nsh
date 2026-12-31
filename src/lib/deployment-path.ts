import { pathKey } from "./paths";
import type { DeployMode, DeploymentAnomaly, DeploymentReason, PathInfo } from "./types";

export type EntryState =
  | { kind: "missing" }
  | { kind: "link_to_skill" }
  | { kind: "link_elsewhere"; detail: string }
  | { kind: "dangling_link"; detail: string }
  | { kind: "real_directory" }
  | { kind: "file" }
  | { kind: "special" }
  | { kind: "unreadable"; message: string };

export interface SkillPath {
  path: string;
  info: PathInfo | undefined;
}

/** 工作区和抽屉使用同一份不接管外部内容的路径分类。 */
export function classifyEntry(info: PathInfo | undefined, source?: SkillPath): EntryState {
  if (info === undefined) return { kind: "unreadable", message: "the entry could not be inspected" };
  if (info.error !== null) return { kind: "unreadable", message: info.error };
  if (!info.exists) return { kind: "missing" };
  if (info.isLink) {
    const detail = info.linkTarget ?? info.linkError ?? "the link target could not be read";
    if (info.targetError !== null) return { kind: "unreadable", message: info.targetError };
    if (!info.targetExists) return { kind: "dangling_link", detail };
    if (!info.targetIsDir || source === undefined) return { kind: "link_elsewhere", detail };
    const sourceCanonical = source.info?.canonical;
    if (info.canonical !== null && sourceCanonical != null) {
      return pathKey(info.canonical) === pathKey(sourceCanonical)
        ? { kind: "link_to_skill" } : { kind: "link_elsewhere", detail };
    }
    if (info.linkTarget !== null) {
      return pathKey(info.linkTarget) === pathKey(source.path)
        ? { kind: "link_to_skill" } : { kind: "link_elsewhere", detail };
    }
    return { kind: "unreadable", message: info.linkError ?? info.canonicalError ?? detail };
  }
  if (info.isDir) return { kind: "real_directory" };
  if (info.isFile) return { kind: "file" };
  return { kind: "special" };
}

/** 副本仅核对目录类型；内容保护留给写操作独立复核。 */
export function deploymentAnomaly(mode: DeployMode, state: EntryState, source: SkillPath | undefined): DeploymentAnomaly | undefined {
  if (mode === "link" && source === undefined) return "skill_files_missing";
  if (state.kind === "missing") return "deployment_missing";
  if (state.kind === "unreadable") return "unreadable";
  if ((mode === "link" && state.kind === "link_to_skill") ||
    (mode === "copy" && state.kind === "real_directory")) return undefined;
  return "entry_differs";
}

export function blockedReason(state: Exclude<EntryState, { kind: "missing" }>): { reason: DeploymentReason; detail: string | null } {
  switch (state.kind) {
    case "link_to_skill": return { reason: "name_conflict", detail: "link" };
    case "link_elsewhere": return { reason: "foreign_link", detail: state.detail };
    case "dangling_link": return { reason: "dangling_link", detail: state.detail };
    case "real_directory": return { reason: "name_conflict", detail: null };
    case "file": return { reason: "file_conflict", detail: null };
    case "special": return { reason: "special_file", detail: null };
    case "unreadable": return { reason: "unreadable", detail: state.message };
  }
}
