import { lstat } from "fs/promises";
import { join } from "path";
import { LibraryNative, parseSkillManifest, StoreNative } from "skills-manager-nsh-native";
import * as api from "./api";
import { appError, toAppError } from "./errors";
import { emitProgress } from "./operation";
import { appDataDirectory, displayPath } from "./paths";
import { isEnoent, readDataDirSkillMd } from "./skill-file";
import type {
  AppError,
  ContentSummary,
  DeleteReport,
  InstalledSkill,
  LocalSkillInfo,
  LocalState,
  OperationTaskContext,
  SkillDescription,
  SkillDetail,
} from "./types";

/** The absolute directory of one Skill in the library. */
export function skillRootPath(dataDir: string, rootRelpath: string): string {
  return displayPath(join(dataDir, "skills", ...safeRelativeSegments(rootRelpath)));
}

/** One Skill whose library directory is gone and needs its record updated. */
export interface MissingSkillUpdate {
  id: string;
  currentHash: string | null;
  state: "missing" | "unknown";
}

export interface MissingPlan {
  skills: InstalledSkill[];
  updates: MissingSkillUpdate[];
}

/** 标记已登记目录的缺失及恢复，恢复后留待显式内容校验。 */
export function planMissingSkills(
  skills: readonly InstalledSkill[],
  infos: readonly ({ exists: boolean; error: string | null } | undefined)[],
): MissingPlan {
  const updates: MissingSkillUpdate[] = [];
  const result = skills.map((skill, index) => {
    const info = infos[index];
    const missing = info !== undefined && !info.exists && info.error === null;
    if (missing && skill.localState !== "missing") {
      updates.push({ id: skill.id, currentHash: skill.currentHash, state: "missing" });
      return { ...skill, localState: "missing" as LocalState };
    }
    if (info?.exists && skill.localState === "missing") {
      updates.push({ id: skill.id, currentHash: null, state: "unknown" });
      return { ...skill, currentHash: null, localState: "unknown" as LocalState };
    }
    return skill;
  });
  return { skills: result, updates };
}

/** The local state a content hash means against a Skill's baseline. */
export function localStateFromBaseline(
  baselineHash: string | null,
  currentHash: string,
): LocalState {
  if (baselineHash === null) {
    return "unknown";
  }
  return baselineHash === currentHash ? "clean" : "modified";
}

/** 检查已登记目录，只返回计划；调用方确认刷新代次后再持久化。 */
export async function inspectSkillDirectories(records: readonly InstalledSkill[]): Promise<MissingPlan> {
  const dataDir = appDataDirectory();
  if (records.length === 0) {
    return { skills: [], updates: [] };
  }
  const roots = records.map((skill) => skillRootPath(dataDir, skill.rootRelpath));
  const infos = await Promise.all(
    roots.map(async (root) => {
      try {
        const stats = await lstat(root);
        return { exists: stats.isDirectory() && !stats.isSymbolicLink(), error: null };
      } catch (error) {
        if (isEnoent(error)) {
          return { exists: false, error: null };
        }
        return { exists: false, error: toAppError(error).message };
      }
    }),
  );
  return planMissingSkills(records, infos);
}

/** Reads every Skill's SKILL.md description; unreadable manifests come back null. */
export async function loadSkillDescriptions(records: readonly InstalledSkill[]): Promise<SkillDescription[]> {
  const dataDir = appDataDirectory();
  const descriptions: SkillDescription[] = [];
  for (const skill of records) {
    descriptions.push({
      skill_id: skill.id,
      description: await readDescription(dataDir, skill),
    });
  }
  return descriptions;
}

async function readDescription(dataDir: string, skill: InstalledSkill): Promise<string | null> {
  let root: string;
  try {
    root = skillRootPath(dataDir, skill.rootRelpath);
  } catch {
    return null;
  }
  try {
    const content = await readDataDirSkillMd(
      join(root, "SKILL.md"),
      "SKILL.md exceeds the 1 MiB limit",
    );
    return parseSkillManifest(content, "SKILL.md").description;
  } catch {
    return null;
  }
}

/** Reads one Skill together with its locally observed state and document. */
export async function loadSkillDetail(id: string): Promise<SkillDetail> {
  const skill = await StoreNative.skill(id);
  if (skill === null) {
    throw appError("NOT_FOUND", "skill was not found");
  }
  const dataDir = appDataDirectory();
  const root = skillRootPath(dataDir, skill.rootRelpath);
  const now = Date.now();
  const summary = await readSkillContentSummary(root);
  if (summary === null) {
    const updated = await StoreNative.updateSkillLocalState(id, null, "missing", now);
    return { skill: updated, local: missingLocalInfo(root, now) };
  }
  const state = localStateFromBaseline(skill.protectionHash, summary.hash);
  const updated = await StoreNative.updateSkillLocalState(id, summary.hash, state, now);
  const local = await localSkillInfo(root, state, summary, now);
  return { skill: updated, local };
}

/** Reads a real library directory's summary without updating its stored state. */
export async function readSkillContentSummary(root: string): Promise<ContentSummary | null> {
  let rootStats;
  try {
    rootStats = await lstat(root);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    throw appError("IO", toAppError(error).message);
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw appError(
      "UNSAFE_PATH",
      `skill root must be a real directory: ${displayPath(root)}`,
    );
  }
  return await api.contentSummary(root, "protection");
}

function missingLocalInfo(root: string, inspectedAt: number): LocalSkillInfo {
  return {
    state: "missing",
    path: displayPath(root),
    current_hash: null,
    file_count: null,
    total_bytes: null,
    metadata: null,
    skill_md: null,
    skill_md_error: null,
    inspected_at: inspectedAt,
  };
}

async function localSkillInfo(
  root: string,
  state: LocalState,
  summary: ContentSummary,
  inspectedAt: number,
): Promise<LocalSkillInfo> {
  const info: LocalSkillInfo = {
    state,
    path: displayPath(root),
    current_hash: summary.hash,
    file_count: summary.fileCount,
    total_bytes: summary.totalBytes,
    metadata: null,
    skill_md: null,
    skill_md_error: null,
    inspected_at: inspectedAt,
  };
  const document = await readDetailSkillMd(root);
  if (document.content !== null) {
    info.skill_md = document.content;
    try {
      info.metadata = parseSkillManifest(document.content, "SKILL.md");
    } catch (error) {
      info.skill_md_error = toAppError(error);
    }
  } else if (document.error !== null) {
    info.skill_md_error = document.error;
  }
  return info;
}

async function readDetailSkillMd(
  root: string,
): Promise<{ content: string | null; error: AppError | null }> {
  try {
    return {
      content: await readDataDirSkillMd(
        join(root, "SKILL.md"),
        "SKILL.md exceeds the 1 MiB detail limit",
      ),
      error: null,
    };
  } catch (error) {
    const failure = toAppError(error);
    if (failure.code === "NOT_FOUND") {
      return { content: null, error: null };
    }
    return { content: null, error: failure };
  }
}

/** Deletes the given Skills one by one and reports each outcome. */
export async function deleteSkills(
  skills: readonly Pick<InstalledSkill, "id" | "localState">[],
  context: OperationTaskContext,
): Promise<DeleteReport> {
  if (skills.length === 0) {
    throw appError("INVALID_INPUT", "at least one skill id is required");
  }
  const report: DeleteReport = { deleted: [], failed: [], cancelled: false };
  const total = skills.length;
  for (let index = 0; index < skills.length; index += 1) {
    const skill = skills[index];
    try {
      emitProgress(context, {
        phase: "deleting",
        current: index,
        total,
        cancellable: true,
      });
      const item = await LibraryNative.deleteSkill(
        skill.id,
        skill.localState === "modified",
        context.id,
        context.onEvent,
      );
      report.deleted.push(item);
    } catch (error) {
      const failure = toAppError(error);
      if (failure.code === "CANCELLED") {
        if (index === 0) {
          throw failure;
        }
        report.cancelled = true;
        break;
      }
      if (failure.code === "LOCAL_MODIFIED") context.onEvent({ type: "library-metadata-changed" });
      report.failed.push({ id: skill.id, error: failure });
    }
  }
  return report;
}

function safeRelativeSegments(relative: string): string[] {
  if (relative.length === 0) {
    throw appError("UNSAFE_PATH", "relative path cannot be empty");
  }
  const segments = relative.split(/[\\/]/);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw appError("UNSAFE_PATH", `unsafe relative path: ${relative}`);
  }
  if (relative.startsWith("/") || relative.startsWith("\\") || /^[A-Za-z]:/.test(relative)) {
    throw appError("UNSAFE_PATH", `unsafe relative path: ${relative}`);
  }
  const names = segments.filter((segment) => segment.length > 0);
  if (names.length === 0) {
    throw appError("UNSAFE_PATH", "relative path cannot be empty");
  }
  return names;
}
