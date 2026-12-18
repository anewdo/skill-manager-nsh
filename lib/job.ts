import { cancelledOperationError } from "./queue";
import type { OperationJob, OperationProgress } from "./types";

/** Throws the cancellation error once the queue flags this job as cancelled. */
export function throwIfCancelled(job: OperationJob): void {
  if (job.isCancelRequested()) {
    throw cancelledOperationError();
  }
}

/** Reports one progress step to the queue, checking cancellation first. */
export function emitProgress(job: OperationJob, progress: OperationProgress): void {
  throwIfCancelled(job);
  job.onEvent({ type: "progress", progress });
}
