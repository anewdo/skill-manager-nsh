import * as api from "./api";
import { appError, logError, toAppError } from "./errors";
import { emitProgress } from "./operation";
import { cancelledOperationError } from "./queue";
import {
  LIBRARY_WRITE_KEY,
  skillSourceLockKey,
  updateCheckLockKey,
} from "./write-locks";
import {
  downloadedGitContent,
  downloadedRemoteContent,
  reusableVerification,
  reusedByRevision,
  reusedByTree,
  treeChangedRemoteContent,
  updateStateFor,
  type RemoteContent,
} from "./update-model";
import type {
  AppError,
  CheckUpdatesReport,
  GitRemoteTarget,
  GitVerification,
  InstalledSkill,
  OperationEvent,
  OperationContext,
  OperationProgress,
  RepositorySnapshot,
  SkillSource,
  UpdateCheckItem,
  UpdateConflictPolicy,
  UpdateOutcome,
  UpdateState,
} from "./types";

interface CheckSession {
  context: OperationContext;
  targets: Map<string, Promise<GitRemoteTarget>>;
  resolvedTargets: Map<string, GitRemoteTarget>;
  snapshots: Map<string, Promise<RepositorySnapshot>>;
}

interface CheckProgress {
  index: number;
  total: number;
  name: string;
}

function cacheKey(url: string, reference: string | null): string {
  return `${url}\u0000${reference ?? ""}`;
}

function checkForwarder(
  context: OperationContext,
  item: CheckProgress,
): (event: OperationEvent) => void {
  return (event) => {
    if (event.type !== "progress") {
      context.onEvent(event);
      return;
    }
    const progress = event.progress;
    const detail =
      progress.detail === undefined ? item.name : `${item.name} · ${progress.detail}`;
    const mapped: OperationProgress = {
      phase: "checking",
      current: item.index,
      total: item.total,
      detail,
      cancellable: true,
    };
    if (progress.bytes !== undefined) {
      mapped.bytes = progress.bytes;
    }
    if (progress.bytesTotal !== undefined) {
      mapped.bytesTotal = progress.bytesTotal;
    }
    context.onEvent({ type: "progress", progress: mapped });
  };
}

/** Resolves a GitHub source target once per batch and shares equivalent targets. */
async function cachedTarget(
  session: CheckSession,
  source: SkillSource,
  forward: (event: OperationEvent) => void,
): Promise<GitRemoteTarget> {
  const url = source.url;
  if (url == null) {
    throw appError("INVALID_INPUT", "GitHub source URL is required");
  }
  const key = cacheKey(url, source.gitRef ?? null);
  let pending = session.targets.get(key);
  if (pending === undefined) {
    pending = api.resolveGitTarget(url, source.gitRef ?? null, session.context.id, forward);
    session.targets.set(key, pending);
  }
  const resolved = await pending;
  const targetKey = cacheKey(resolved.url, resolved.reference);
  const existing = session.resolvedTargets.get(targetKey);
  if (existing !== undefined) {
    return existing;
  }
  session.resolvedTargets.set(targetKey, resolved);
  return resolved;
}

/** Fetches one snapshot per resolved target; failures are shared by later Skills. */
async function cachedSnapshot(
  session: CheckSession,
  target: GitRemoteTarget,
  forward: (event: OperationEvent) => void,
): Promise<RepositorySnapshot> {
  const key = cacheKey(target.url, target.reference);
  let pending = session.snapshots.get(key);
  if (pending === undefined) {
    pending = api.fetchGitSnapshot(
      target.url,
      target.reference,
      target.revision,
      session.context.id,
      forward,
    );
    session.snapshots.set(key, pending);
  }
  return await pending;
}

function reportCheckStep(
  forward: (event: OperationEvent) => void,
  detail: string,
): void {
  forward({
    type: "progress",
    progress: { phase: "checking", detail, cancellable: true },
  });
}

/** Aligns stored verification lineage with canonical source formatting. */
async function canonicalVerification(
  previous: GitVerification | null,
): Promise<GitVerification | null> {
  if (previous === null) {
    return null;
  }
  try {
    return {
      ...previous,
      source: await api.canonicalizeSource(previous.source),
    };
  } catch {
    return null;
  }
}

async function checkRemote(
  session: CheckSession,
  skill: InstalledSkill,
  forward: (event: OperationEvent) => void,
): Promise<RemoteContent> {
  const context = session.context;
  if (skill.source === null) {
    throw appError("UNSUPPORTED", "skill has no remote source");
  }
  const source = await api.canonicalizeSource(skill.source);
  if (source.sourceType !== "github") {
    const downloaded = await api.downloadSource(source, context.id, forward);
    try {
      reportCheckStep(forward, "verifying file contents");
      const summary = await api.contentSummary(downloaded.root, "version");
      return downloadedRemoteContent(
        summary.hash,
        downloaded.revision ?? downloaded.digest ?? null,
      );
    } finally {
      try {
        reportCheckStep(forward, "cleaning up");
      } finally {
        downloaded.dispose();
      }
    }
  }

  const target = await cachedTarget(session, source, forward);
  const previous = await canonicalVerification(await api.gitVerification(skill.id));
  const applicable = reusableVerification(previous, skill, source, target.reference);
  const byRevision = reusedByRevision(applicable, target.revision);
  if (byRevision !== null) {
    return byRevision;
  }
  const snapshot = await cachedSnapshot(session, target, forward);
  reportCheckStep(forward, "comparing skill trees");
  const inspected = await api.inspectSnapshotSkill(
    snapshot,
    source,
    context.id,
    forward,
    applicable?.identity.root ?? null,
  );
  const byTree = reusedByTree(applicable, inspected.root, inspected.identity);
  if (byTree !== null) {
    return byTree;
  }
  // Tree OID differs from the verified baseline: Git's cryptographic tree hash
  // already proves content changed, so skip downloading and hashing every file.
  if (applicable !== null) {
    return treeChangedRemoteContent(applicable, inspected.identity.revision);
  }

  // Only unverified Skills (no reusable tree baseline) still stage to compute
  // the newline-normalized content hash once; the result stores a verification.
  reportCheckStep(forward, "preparing files");
  const staged = await api.stageSnapshotSkill(
    snapshot,
    inspected.root,
    context.id,
    forward,
  );
  try {
    reportCheckStep(forward, "verifying file contents");
    const summary = await api.contentSummary(staged.root, "version");
    return downloadedGitContent(
      source,
      inspected.identity,
      skill.baselineHash,
      summary.hash,
      staged.revision ?? staged.digest ?? null,
    );
  } finally {
    try {
      reportCheckStep(forward, "cleaning up");
    } finally {
      staged.dispose();
    }
  }
}

export interface CheckUpdatesOptions {
  /** Whether provider failures are recorded as check_failed; silent checks leave the state untouched. */
  recordFailures?: boolean;
}

async function recordCheckSuccess(
  context: OperationContext,
  skill: InstalledSkill,
  remote: RemoteContent,
  updateState: UpdateState,
  checkedAt: number,
): Promise<boolean> {
  return await context.runWithWriteLock(async () => {
    if (context.isCancelRequested()) {
      throw cancelledOperationError();
    }
    return await api.updateUpdateCheck(
      skill.id,
      skill.baselineHash,
      skill.source?.sourceKey ?? null,
      remote.revision,
      updateState,
      checkedAt,
      null,
      remote.verification,
    );
  }, { exclusive: [updateCheckLockKey(skill.id)] });
}

async function recordCheckFailure(
  context: OperationContext,
  skill: InstalledSkill,
  failure: AppError,
  checkedAt: number,
): Promise<{ updated: boolean; error: AppError }> {
  logError(failure, `update-check skill=${skill.id}`);
  try {
    return await context.runWithWriteLock(async () => {
      if (context.isCancelRequested()) {
        throw cancelledOperationError();
      }
      const updated = await api.updateUpdateCheck(
        skill.id,
        skill.baselineHash,
        skill.source?.sourceKey ?? null,
        skill.remoteRevision,
        "check_failed",
        checkedAt,
        failure.message,
        null,
      );
      return { updated, error: failure };
    }, { exclusive: [updateCheckLockKey(skill.id)] });
  } catch (error) {
    const wrapped = toAppError(error);
    if (wrapped.code === "CANCELLED") {
      throw wrapped;
    }
    return { updated: false, error: wrapped };
  }
}

/** Checks the given Skills one by one and records each outcome in the store. */
export async function checkUpdates(
  ids: string[],
  context: OperationContext,
  options: CheckUpdatesOptions = {},
): Promise<CheckUpdatesReport> {
  if (ids.length === 0) {
    throw appError("INVALID_INPUT", "at least one skill id is required");
  }
  const report: CheckUpdatesReport = { checked: [], failed: [], cancelled: false };
  const session: CheckSession = {
    context,
    targets: new Map(),
    resolvedTargets: new Map(),
    snapshots: new Map(),
  };
  const total = ids.length;
  let changed = false;
  try {
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      const skill = await api.storeSkill(id);
      try {
        emitProgress(context, {
          phase: "checking",
          current: index,
          total,
          ...(skill !== null ? { detail: skill.displayName } : {}),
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
      if (skill === null) {
        const failure = appError("NOT_FOUND", "skill was not found");
        logError(failure, `update-check skill=${id}`);
        report.failed.push({ id, error: failure });
        continue;
      }

      const forward = checkForwarder(context, {
        index,
        total,
        name: skill.displayName,
      });
      const checkedAt = Date.now();
      let remote: RemoteContent;
      try {
        remote = await checkRemote(session, skill, forward);
      } catch (error) {
        const failure = toAppError(error);
        if (failure.code === "CANCELLED") {
          if (index === 0) {
            throw failure;
          }
          report.cancelled = true;
          break;
        }
        if (options.recordFailures === false) {
          logError(failure, `update-check skill=${skill.id}`);
          report.failed.push({ id, error: failure });
          continue;
        }
        let recorded: { updated: boolean; error: AppError };
        try {
          recorded = await recordCheckFailure(context, skill, failure, checkedAt);
        } catch (recordError) {
          const recordFailure = toAppError(recordError);
          if (recordFailure.code === "CANCELLED") {
            if (index === 0) {
              throw recordFailure;
            }
            report.cancelled = true;
            break;
          }
          recorded = { updated: false, error: recordFailure };
        }
        if (recorded.updated) {
          changed = true;
        }
        logError(recorded.error, `update-check skill=${skill.id}`);
        report.failed.push({ id, error: recorded.error });
        continue;
      }

      const updateState: UpdateState = updateStateFor(skill, remote.hash);
      let recorded: boolean;
      try {
        recorded = await recordCheckSuccess(context, skill, remote, updateState, checkedAt);
      } catch (error) {
        const failure = toAppError(error);
        if (failure.code === "CANCELLED") {
          if (index === 0) {
            throw failure;
          }
          report.cancelled = true;
          break;
        }
        logError(failure, `update-check skill=${skill.id}`);
        report.failed.push({ id, error: failure });
        continue;
      }
      if (!recorded) {
        continue;
      }
      changed = true;
      const item: UpdateCheckItem = {
        id: skill.id,
        display_name: skill.displayName,
        update_state: updateState,
        remote_revision: remote.revision,
        checked_at: checkedAt,
      };
      report.checked.push(item);
    }
  } finally {
    const cached = await Promise.allSettled(session.snapshots.values());
    for (const result of cached) {
      if (result.status === "fulfilled") {
        result.value.dispose();
      }
    }
  }
  if (changed) {
    context.onEvent({ type: "library-changed" });
  }
  return report;
}

/** Downloads one Skill update and commits it atomically under the write lock. */
export async function applyUpdate(
  id: string,
  policy: UpdateConflictPolicy,
  context: OperationContext,
): Promise<UpdateOutcome> {
  const validated = await api.validateUpdate(id, policy, context.id, context.onEvent);
  emitProgress(context, { phase: "downloading", cancellable: true });
  const downloaded = await api.downloadSource(
    validated.source,
    context.id,
    context.onEvent,
  );
  try {
    emitProgress(context, { phase: "validating", cancellable: true });
    return await context.runWithWriteLock(() =>
      api.commitUpdate(
        downloaded,
        validated.skill.id,
        validated.skill.rootRelpath,
        policy,
        context.id,
        context.onEvent,
      ),
      { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey(validated.skill.id)] },
    );
  } finally {
    downloaded.dispose();
  }
}
