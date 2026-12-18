import { signal, type Signal } from "nsh";
import { toAppError } from "./errors";
import type {
  AppError,
  JobEvent,
  OperationJob,
  OperationKind,
  OperationLabel,
  OperationLane,
  OperationSnapshot,
  OperationState,
} from "./types";

export interface OperationQueueOptions {
  /** Requests native cancellation for an operation that is still queued or running. */
  cancelJob(id: string): void;
  onLibraryChanged?(): void;
  onDeploymentChanged?(): void;
  onProgress?(snapshot: OperationSnapshot): void;
  onTerminal?(snapshot: OperationSnapshot): void;
  onCancelFailed?(error: AppError): void;
}

export interface StartOperationInput<T> {
  kind: OperationKind;
  label?: OperationLabel;
  run: (job: OperationJob) => Promise<T>;
}

export interface OperationQueue {
  readonly operations: Signal<Record<string, OperationSnapshot>>;
  readonly activeOperation: Signal<OperationSnapshot | null>;
  start<T>(input: StartOperationInput<T>): string;
  cancel(id: string): void;
  operation(id: string): OperationSnapshot | null;
}

function isTerminal(snapshot: OperationSnapshot): boolean {
  return (
    snapshot.state === "succeeded" || snapshot.state === "failed" || snapshot.state === "cancelled"
  );
}

let nextSequence = 0;

function nextId(): string {
  nextSequence += 1;
  return `${Date.now().toString(36)}-${nextSequence.toString(36)}`;
}

function cancelledError(): AppError {
  return { code: "CANCELLED", message: "operation was cancelled", retryable: false };
}

/** The app's operation queue: snapshots, active selection, progress and cancellation. */
export function createOperationQueue(options: OperationQueueOptions): OperationQueue {
  const operations = signal<Record<string, OperationSnapshot>>({});
  const activeOperation = signal<OperationSnapshot | null>(null);
  const queuedOrder: string[] = [];
  const running = new Map<string, { lane: OperationLane; since: number }>();

  function computeActive(): OperationSnapshot | null {
    let best: { id: string; lane: number; since: number } | null = null;
    for (const [id, info] of running) {
      const lane = info.lane === "transfer" ? 0 : 1;
      if (best === null || lane < best.lane || (lane === best.lane && info.since < best.since)) {
        best = { id, lane, since: info.since };
      }
    }
    if (best !== null) {
      return operations()[best.id] ?? null;
    }
    for (const id of queuedOrder) {
      const snapshot = operations()[id];
      if (snapshot !== undefined && snapshot.state === "queued") {
        return snapshot;
      }
    }
    return null;
  }

  function update(id: string, next: OperationSnapshot): void {
    operations.set({ ...operations(), [id]: next });
    activeOperation.set(computeActive());
  }

  function removeQueued(id: string): void {
    const index = queuedOrder.indexOf(id);
    if (index >= 0) {
      queuedOrder.splice(index, 1);
    }
  }

  function settle(
    id: string,
    state: OperationState,
    result: unknown,
    error: AppError | null,
  ): void {
    const current = operations()[id];
    if (current === undefined || isTerminal(current)) {
      return;
    }
    const next: OperationSnapshot = {
      ...current,
      state,
      result,
      error,
      updated_at: Date.now(),
    };
    removeQueued(id);
    running.delete(id);
    update(id, next);
    options.onTerminal?.(next);
  }

  function handleEvent(id: string, event: JobEvent): void {
    const current = operations()[id];
    if (current === undefined) {
      return;
    }
    if (event.type === "library-changed") {
      options.onLibraryChanged?.();
      return;
    }
    if (event.type === "deployment-changed") {
      options.onDeploymentChanged?.();
      return;
    }
    if (isTerminal(current)) {
      return;
    }
    if (event.type === "started") {
      removeQueued(id);
      if (!running.has(id)) {
        running.set(id, { lane: event.lane, since: Date.now() });
      }
      update(id, { ...current, state: "running", updated_at: Date.now() });
      if (current.cancel_requested) {
        requestCancel(id);
      }
      return;
    }
    if (!running.has(id)) {
      return;
    }
    const next: OperationSnapshot = {
      ...current,
      state: "running",
      progress: event.progress,
      updated_at: Date.now(),
    };
    update(id, next);
    options.onProgress?.(next);
  }

  function start<T>(input: StartOperationInput<T>): string {
    const id = nextId();
    const now = Date.now();
    const snapshot: OperationSnapshot = {
      id,
      kind: input.kind,
      state: "queued",
      cancel_requested: false,
      ...(input.label !== undefined ? { label: input.label } : {}),
      progress: null,
      result: null,
      error: null,
      created_at: now,
      updated_at: now,
    };
    queuedOrder.push(id);
    update(id, snapshot);
    const job: OperationJob = {
      id,
      onEvent: (event) => handleEvent(id, event),
    };
    void (async () => {
      await Promise.resolve();
      const current = operations()[id];
      if (current === undefined || isTerminal(current)) {
        return;
      }
      if (current.cancel_requested) {
        settle(id, "cancelled", null, cancelledError());
        return;
      }
      try {
        const result = await input.run(job);
        settle(id, "succeeded", result, null);
      } catch (error) {
        const failure = toAppError(error);
        settle(id, failure.code === "CANCELLED" ? "cancelled" : "failed", null, failure);
      }
    })();
    return id;
  }

  function requestCancel(id: string): "accepted" | "not_found" | "failed" {
    try {
      options.cancelJob(id);
      return "accepted";
    } catch (error) {
      const failure = toAppError(error);
      if (failure.code === "NOT_FOUND") {
        return "not_found";
      }
      options.onCancelFailed?.(failure);
      return "failed";
    }
  }

  function cancel(id: string): void {
    const current = operations()[id];
    if (current === undefined || isTerminal(current)) {
      return;
    }
    if (requestCancel(id) === "failed") {
      return;
    }
    update(id, { ...current, cancel_requested: true, updated_at: Date.now() });
  }

  function operation(id: string): OperationSnapshot | null {
    return operations()[id] ?? null;
  }

  return { operations, activeOperation, start, cancel, operation };
}
