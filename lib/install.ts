import * as api from "./api";
import { emitProgress } from "./job";
import type { InstallResult, OperationJob, SkillSource } from "./types";

/** Downloads, stages and atomically installs one remote Skill source. */
export async function installFromSource(
  source: SkillSource,
  job: OperationJob,
): Promise<InstallResult> {
  const prepared = await job.runInMaintenance(() =>
    api.prepareInstall(source, job.id, job.onEvent),
  );
  emitProgress(job, {
    phase: "downloading",
    cancellable: true,
  });
  const downloaded = await api.downloadSource(prepared, job.id, job.onEvent);
  try {
    emitProgress(job, {
      phase: "validating",
      cancellable: true,
    });
    const outcome = await job.runInMaintenance(() =>
      api.commitPrepared(
        downloaded.id,
        prepared,
        { phase: "installing", cancellable: false },
        job.id,
        job.onEvent,
      ),
    );
    return {
      ...outcome.skill,
      unmanaged_copy: outcome.unmanaged_copy,
    };
  } finally {
    try {
      await api.releaseDownload(downloaded.id);
    } catch {
      // The downloaded handle is already released when its operation was cancelled.
    }
  }
}
