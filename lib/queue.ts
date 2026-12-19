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
  /** Opens the shared native job token before the operation runs. */
  openJob?(id: string): Promise<void> | void;
  /** Closes the shared native job token after the operation finishes. */
  closeJob?(id: string): Promise<void> | void;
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
  /** Runs a formal write exclusively with maintenance-lane operations. */
  runMaintenance<T>(task: () => Promise<T>): Promise<T>;
}

function isTerminal(snapshot: OperationSnapshot): boolean {
  return (
    snapshot.state === "succeeded" || snapshot.state === "failed" || snapshot.state === "cancelled"
  );
}

function laneFor(kind: OperationKind): OperationLane {
  return kind === "delete" || kind === "rename" || kind === "deploy" ? "maintenance" : "transfer";
}

let nextSequence = 0;

function nextId(): string {
  nextSequence += 1;
  return `${Date.now().toString(36)}-${nextSequence.toString(36)}`;
}

export function cancelledOperationError(): AppError {
  return { code: "CANCELLED", message: "operation was cancelled", retryable: false };
}

/** The app's operation queue: snapshots, lane scheduling, progress and cancellation. */
export function createOperationQueue(options: OperationQueueOptions): OperationQueue {
  const operations = signal<Record<string, OperationSnapshot>>({});
  const activeOperation = signal<OperationSnapshot | null>(null);
  const queuedOrder: string[] = [];
  const running = new Map<string, { lane: OperationLane; since: number }>();
  const pendingRuns = new Map<string, (job: OperationJob) => Promise<unknown>>();
  const laneQueues: Record<OperationLane, string[]> = { transfer: [], maintenance: [] };
  const laneRunning: Record<OperationLane, boolean> = { transfer: false, maintenance: false };

  // Formal writes share one maintenance lock: maintenance-lane operations hold
  // it for their full run, and transfer-lane commits join it for their commit.
  let maintenanceBusy = false;
  const maintenanceWaiters: (() => void)[] = [];

  async function acquireMaintenance(): Promise<void> {
    if (!maintenanceBusy) {
      maintenanceBusy = true;
      return;
    }
    await new Promise<void>((resolve) => {
      maintenanceWaiters.push(resolve);
    });
  }

  function releaseMaintenance(): void {
    const next = maintenanceWaiters.shift();
    if (next !== undefined) {
      next();
    } else {
      maintenanceBusy = false;
    }
  }

  async function runMaintenance<T>(task: () => Promise<T>): Promise<T> {
    await acquireMaintenance();
    try {
      return await task();
    } finally {
      releaseMaintenance();
    }
  }

  function ensureJobActive(id: string): void {
    const current = operations()[id];
    if (current === undefined || isTerminal(current) || current.cancel_requested) {
      throw cancelledOperationError();
    }
  }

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
    if (isTerminal(current) || !running.has(id)) {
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

  async function execute(
    id: string,
    run: (job: OperationJob) => Promise<unknown>,
    lane: OperationLane,
  ): Promise<void> {
    let opened = false;
    try {
      if (options.openJob !== undefined) {
        await options.openJob(id);
        opened = true;
      }
      const afterOpen = operations()[id];
      if (afterOpen === undefined || isTerminal(afterOpen)) {
        return;
      }
      if (afterOpen.cancel_requested) {
        requestCancel(id);
        settle(id, "cancelled", null, cancelledOperationError());
        return;
      }
      const job: OperationJob = {
        id,
        onEvent: (event) => handleEvent(id, event),
        isCancelRequested: () => operations()[id]?.cancel_requested ?? false,
        runInMaintenance: async <T>(task: () => Promise<T>): Promise<T> => {
          if (lane === "maintenance") {
            ensureJobActive(id);
            return await task();
          }
          await acquireMaintenance();
          try {
            ensureJobActive(id);
            return await task();
          } finally {
            releaseMaintenance();
          }
        },
      };
      const result = await run(job);
      settle(id, "succeeded", result, null);
    } catch (error) {
      const failure = toAppError(error);
      settle(id, failure.code === "CANCELLED" ? "cancelled" : "failed", null, failure);
    } finally {
      if (opened && options.closeJob !== undefined) {
        try {
          await options.closeJob(id);
        } catch {
          // Closing a per-job token must never change the operation outcome.
        }
      }
      const current = operations()[id];
      if (current !== undefined && !isTerminal(current)) {
        settle(id, "failed", null, {
          code: "INTERNAL",
          message: "operation finished without settling",
          retryable: false,
        });
      }
      running.delete(id);
    }
  }

  async function drainLane(lane: OperationLane): Promise<void> {
    if (laneRunning[lane]) return;
    laneRunning[lane] = true;
    try {
      while (true) {
        const id = laneQueues[lane][0];
        if (id === undefined) break;
        laneQueues[lane].shift();
        const run = pendingRuns.get(id);
        pendingRuns.delete(id);
        if (lane === "maintenance") {
          await acquireMaintenance();
        }
        try {
          const current = operations()[id];
          if (current === undefined || isTerminal(current) || run === undefined) {
            removeQueued(id);
            continue;
          }
          removeQueued(id);
          if (current.cancel_requested) {
            settle(id, "cancelled", null, cancelledOperationError());
            continue;
          }
          running.set(id, { lane, since: Date.now() });
          update(id, { ...current, state: "running", updated_at: Date.now() });
          await execute(id, run, lane);
        } finally {
          if (lane === "maintenance") {
            releaseMaintenance();
          }
        }
      }
    } finally {
      laneRunning[lane] = false;
    }
  }

  function scheduleLane(lane: OperationLane): void {
    void Promise.resolve().then(() => drainLane(lane));
  }

  function start<T>(input: StartOperationInput<T>): string {
    const id = nextId();
    const lane = laneFor(input.kind);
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
    laneQueues[lane].push(id);
    pendingRuns.set(id, input.run);
    update(id, snapshot);
    scheduleLane(lane);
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
    if (!running.has(id)) {
      // A queued operation has not opened its native token yet; drop it from its lane.
      const lane = laneFor(current.kind);
      const queue = laneQueues[lane];
      const index = queue.indexOf(id);
      if (index >= 0) {
        queue.splice(index, 1);
      }
      pendingRuns.delete(id);
      settle(id, "cancelled", null, cancelledOperationError());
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

  return { operations, activeOperation, start, cancel, operation, runMaintenance };
}
