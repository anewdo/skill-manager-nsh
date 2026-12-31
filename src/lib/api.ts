import { randomUUID } from "crypto";
import { AgentsNative, FsNative, SourcesNative, StoreNative, TasksNative } from "skills-manager-nsh-native";
import type {
  AgentPatch, AgentUpdateResult, ContentSummary, ExtractedArchive,
  GitVerification,
  SkillSource, StagedSkill, UpdateState,
} from "./types";

/** Extracts a ZIP archive into a disposable instance, or null when its digest matches. */
export function extractZip(
  path: string,
  oldDigest: string | null,
): Promise<ExtractedArchive | null> {
  return withTemporaryTask("extract-zip", (id) => FsNative.extractZip(path, oldDigest, id, () => {}));
}

/** Downloads a remote Skill source outside any operation queue, for previews. */
export function downloadTransientSource(
  source: SkillSource,
): Promise<StagedSkill> {
  return withTemporaryTask("download", (id) => SourcesNative.download(source, id, () => {}));
}

async function withTemporaryTask<T>(prefix: string, run: (id: string) => Promise<T>): Promise<T> {
  const taskId = `${prefix}-${randomUUID()}`;
  TasksNative.register(taskId);
  try {
    return await run(taskId);
  } finally {
    try {
      TasksNative.unregister(taskId);
    } catch {
      // 注销失败不改变任务结果。
    }
  }
}

/** Computes a directory tree's content hash, file count and total bytes. */
export async function contentSummary(
  path: string,
  purpose: "version" | "protection",
): Promise<ContentSummary> {
  return await FsNative.contentSummary(path, purpose);
}

/** Records one update check result when the Skill still has the expected lineage. */
export async function updateUpdateCheck(
  id: string,
  expectedBaselineHash: string | null,
  expectedSourceKey: string | null,
  remoteRevision: string | null,
  updateState: UpdateState,
  checkedAt: number,
  lastError: string | null,
  verification: GitVerification | null,
): Promise<boolean> {
  return await StoreNative.updateUpdateCheck(
    id,
    { baselineHash: expectedBaselineHash, sourceKey: expectedSourceKey },
    remoteRevision,
    updateState,
    checkedAt,
    lastError,
    verification,
  );
}

export async function updateAgent(
  agentKey: string,
  patch: AgentPatch,
): Promise<AgentUpdateResult> {
  return await AgentsNative.update(agentKey, patch, patch.projectSkillsPath === null);
}
