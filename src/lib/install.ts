import * as api from "./api";
import { emitProgress } from "./operation";
import { LIBRARY_WRITE_KEY } from "./write-locks";
import type { InstallResult, OperationContext, SkillSource } from "./types";

/** Downloads, stages and atomically installs one remote Skill source. */
export async function installFromSource(
  source: SkillSource,
  context: OperationContext,
): Promise<InstallResult> {
  // 来源冲突在持有写锁的提交阶段再次检查。
  const validatedSource = await api.validateInstallSource(
    source,
    context.id,
    context.onEvent,
  );
  emitProgress(context, {
    phase: "downloading",
    cancellable: true,
  });
  const downloaded = await api.downloadSource(validatedSource, context.id, context.onEvent);
  try {
    emitProgress(context, {
      phase: "validating",
      cancellable: true,
    });
    const outcome = await context.runWithWriteLock(() =>
      api.commitPrepared(
        downloaded,
        context.id,
        context.onEvent,
      ),
      { exclusive: [LIBRARY_WRITE_KEY] },
    );
    return {
      ...outcome.skill,
      unmanaged_copy: outcome.unmanagedCopy,
    };
  } finally {
    downloaded.dispose();
  }
}
