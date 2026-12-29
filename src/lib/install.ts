import * as api from "./api";
import { emitProgress } from "./operation";
import { LIBRARY_WRITE_KEY } from "./write-locks";
import type { InstallResult, OperationContext, SkillSource } from "./types";

/** Downloads, stages and atomically installs one remote Skill source. */
export async function installFromSource(
  source: SkillSource,
  context: OperationContext,
): Promise<InstallResult> {
  // Validation is read-only; lineage conflicts and stale cleanup are checked
  // again inside the write-locked commit.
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
        downloaded.id,
        validatedSource,
        { phase: "installing", cancellable: false },
        context.id,
        context.onEvent,
      ),
      { exclusive: [LIBRARY_WRITE_KEY] },
    );
    return {
      ...outcome.skill,
      unmanaged_copy: outcome.unmanaged_copy,
    };
  } finally {
    try {
      await api.releaseDownloadedSource(downloaded.id);
    } catch {
      // The downloaded handle is already released when its operation was cancelled.
    }
  }
}
