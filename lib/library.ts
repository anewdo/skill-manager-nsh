import { join } from "path";
import * as api from "./api";
import { appError, toAppError } from "./errors";
import { emitProgress } from "./operation";
import { parseSkillManifest } from "./manifest";
import { displayPath } from "./paths";
import type {
  AppError,
  ContentSummary,
  DeleteReport,
  InstalledSkill,
  LocalSkillInfo,
  LocalState,
  OperationContext,
  PathInfo,
  SkillDescription,
  SkillDetail,
} from "./types";

export const MAX_SKILL_MD_BYTES = 1024 * 1024;

let dataDirectoryPromise: Promise<string> | null = null;

/** Reads the application's data directory once. */
export function loadDataDirectory(): Promise<string> {
  if (dataDirectoryPromise === null) {
    dataDirectoryPromise = api.dataDirectory().catch((error) => {
      dataDirectoryPromise = null;
      throw error;
    });
  }
  return dataDirectoryPromise;
}

/** The absolute directory of one Skill in the library. */
export function skillRootPath(dataDir: string, rootRelpath: string): string {
  return displayPath(join(dataDir, "skills", ...safeRelativeSegments(rootRelpath)));
}

/** One Skill whose library directory is gone and needs its record updated. */
export interface MissingSkillUpdate {
  id: string;
  currentHash: string | null;
}

export interface MissingPlan {
  skills: InstalledSkill[];
  updates: MissingSkillUpdate[];
}

/** Marks Skills whose library directory is gone as missing. */
export function planMissingSkills(
  skills: readonly InstalledSkill[],
  infos: readonly (PathInfo | undefined)[],
): MissingPlan {
  const updates: MissingSkillUpdate[] = [];
  const result = skills.map((skill, index) => {
    const info = infos[index];
    const missing = info !== undefined && !info.exists && info.error === null;
    if (missing && skill.local_state !== "missing") {
      updates.push({ id: skill.id, currentHash: skill.current_hash });
      return { ...skill, local_state: "missing" as LocalState };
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

/** Lists the library, marking Skills whose files disappeared as missing. */
export async function loadSkills(): Promise<InstalledSkill[]> {
  const [dataDir, records] = await Promise.all([loadDataDirectory(), api.storeSkills()]);
  if (records.length === 0) {
    return [];
  }
  const roots = records.map((skill) => skillRootPath(dataDir, skill.root_relpath));
  const infos = await api.inspectPaths(roots);
  const plan = planMissingSkills(records, infos);
  const now = Date.now();
  for (const update of plan.updates) {
    await api.updateSkillLocalState(update.id, update.currentHash, "missing", now);
  }
  return plan.skills;
}

/** Reads every Skill's SKILL.md description; unreadable manifests come back null. */
export async function loadSkillDescriptions(): Promise<SkillDescription[]> {
  const [dataDir, records] = await Promise.all([loadDataDirectory(), api.storeSkills()]);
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
    root = skillRootPath(dataDir, skill.root_relpath);
  } catch {
    return null;
  }
  try {
    const content = await api.readTextFile(join(root, "SKILL.md"), MAX_SKILL_MD_BYTES);
    return parseSkillManifest(content, "SKILL.md").description;
  } catch {
    return null;
  }
}

/** Reads one Skill together with its locally observed state and document. */
export async function loadSkillDetail(id: string): Promise<SkillDetail> {
  const skill = await api.storeSkill(id);
  if (skill === null) {
    throw appError("NOT_FOUND", "skill was not found");
  }
  const dataDir = await loadDataDirectory();
  const root = skillRootPath(dataDir, skill.root_relpath);
  const [info] = await api.inspectPaths([root]);
  const now = Date.now();
  if (info === undefined || (!info.exists && info.error === null)) {
    const updated = await api.updateSkillLocalState(id, null, "missing", now);
    return { skill: updated, local: missingLocalInfo(root, now) };
  }
  if (info.error !== null) {
    throw appError("IO", info.error);
  }
  if (info.is_link || !info.is_dir) {
    throw appError(
      "UNSAFE_PATH",
      `skill root must be a real directory: ${displayPath(root)}`,
    );
  }
  const summary = await api.contentSummary(root);
  const state = localStateFromBaseline(skill.baseline_hash, summary.hash);
  const updated = await api.updateSkillLocalState(id, summary.hash, state, now);
  const local = await localSkillInfo(root, state, summary, now);
  return { skill: updated, local };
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
    file_count: summary.file_count,
    total_bytes: summary.total_bytes,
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
  const path = join(root, "SKILL.md");
  const [info] = await api.inspectPaths([path]);
  if (info === undefined || !info.target_exists) {
    if (info !== undefined && info.target_error !== null) {
      return { content: null, error: appError("IO", info.target_error) };
    }
    return { content: null, error: null };
  }
  try {
    return {
      content: await api.readTextFile(path, MAX_SKILL_MD_BYTES),
      error: null,
    };
  } catch (error) {
    return { content: null, error: mapSkillMdReadError(error) };
  }
}

function mapSkillMdReadError(error: unknown): AppError {
  const failure = toAppError(error);
  const reason =
    typeof failure.details === "object" && failure.details !== null
      ? (failure.details as { reason?: unknown }).reason
      : undefined;
  if (failure.code === "INVALID_SKILL" && reason === "too_large") {
    return appError("INVALID_SKILL", "SKILL.md exceeds the 1 MiB detail limit");
  }
  if (failure.code === "INVALID_SKILL" && reason === "not_utf8") {
    return appError("INVALID_SKILL", "SKILL.md is not UTF-8");
  }
  return failure;
}

/** Deletes the given Skills one by one and reports each outcome. */
export async function deleteSkills(
  ids: string[],
  confirmModified: boolean,
  context: OperationContext,
): Promise<DeleteReport> {
  if (ids.length === 0) {
    throw appError("INVALID_INPUT", "at least one skill id is required");
  }
  const report: DeleteReport = { deleted: [], failed: [], cancelled: false };
  const total = ids.length;
  for (let index = 0; index < ids.length; index += 1) {
    const id = ids[index];
    try {
      emitProgress(context, {
        phase: "deleting",
        current: index,
        total,
        cancellable: true,
      });
    } catch (error) {
      const failure = toAppError(error);
      if (failure.code === "CANCELLED" && index > 0) {
        report.cancelled = true;
        break;
      }
      throw failure;
    }
    try {
      const item = await api.deleteSkill(id, confirmModified, context.id, context.onEvent);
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
      report.failed.push({ id, error: failure });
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
