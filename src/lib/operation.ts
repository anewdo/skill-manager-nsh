import { cancelledOperationError } from "./queue";
import type { OperationContext, OperationProgress } from "./types";

/** Throws the cancellation error once the queue flags this operation as cancelled. */
export function throwIfCancelled(context: OperationContext): void {
  if (context.isCancelRequested()) {
    throw cancelledOperationError();
  }
}

/** Reports one progress step to the queue, checking cancellation first. */
export function emitProgress(context: OperationContext, progress: OperationProgress): void {
  throwIfCancelled(context);
  context.onEvent({ type: "progress", progress });
}
