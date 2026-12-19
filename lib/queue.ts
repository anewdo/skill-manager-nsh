import { signal, type Signal } from "nsh";
import { toAppError } from "./errors";
import type {
  AppError,
  OperationKind,
  OperationLabel,
  OperationQueueName,
  OperationSnapshot,
  OperationState,
  OperationContext,
  OperationEvent,
} from "./types";

export interface OperationQueueOptions {
  /** Requests native cancellation for an operation that is still queued or running. */
  cancelTask(id: string): void;
  /** Registers the cancellation token shared by the operation task's native primitives. */
  registerTask?(id: string): Promise<void> | void;
  /** Unregisters the operation task's cancellation token after the operation finishes. */
  unregisterTask?(id: string): Promise<void> | void;
  onLibraryChanged?(): void;
  onDeploymentChanged?(): void;
  onProgress?(snapshot: OperationSnapshot): void;
  onTerminal?(snapshot: OperationSnapshot): void;
  onCancelFailed?(error: AppError): void;
}

export interface StartOperationInput<T> {
  kind: OperationKind;
  label?: OperationLabel;
  run: (context: OperationContext) => Promise<T>;
}

export interface OperationQueue {
  readonly operations: Signal<Record<string, OperationSnapshot>>;
  readonly activeOperation: Signal<OperationSnapshot | null>;
  start<T>(input: StartOperationInput<T>): string;
  cancel(id: string): void;
  operation(id: string): OperationSnapshot | null;
  /** Acquires the write lock and runs a standalone write section. */
  runWithWriteLock<T>(section: () => Promise<T>): Promise<T>;
}

function isTerminal(snapshot: OperationSnapshot): boolean {
  return (
    snapshot.state === "succeeded" || snapshot.state === "failed" || snapshot.state === "cancelled"
  );
}

function queueNameFor(kind: OperationKind): OperationQueueName {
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

/** The app's operation queue: snapshots, two serial queues, the write lock, progress and cancellation. */
export function createOperationQueue(options: OperationQueueOptions): OperationQueue {
  const operations = signal<Record<string, OperationSnapshot>>({});
  const activeOperation = signal<OperationSnapshot | null>(null);
  const queuedOrder: string[] = [];
  const running = new Map<string, { queueName: OperationQueueName; since: number }>();
  const pendingRuns = new Map<string, (context: OperationContext) => Promise<unknown>>();
  const queues: Record<OperationQueueName, string[]> = { transfer: [], maintenance: [] };
  const draining: Record<OperationQueueName, boolean> = { transfer: false, maintenance: false };

  // Formal writes share one write lock: maintenance-queue operations hold it
  // for their full run, and transfer-queue tasks take it for their write sections.
  let writeLockHeld = false;
  const writeLockWaiters: (() => void)[] = [];

  async function acquireWriteLock(): Promise<void> {
    if (!writeLockHeld) {
      writeLockHeld = true;
      return;
    }
    await new Promise<void>((resolve) => {
      writeLockWaiters.push(resolve);
    });
  }

  function releaseWriteLock(): void {
    const next = writeLockWaiters.shift();
    if (next !== undefined) {
      next();
    } else {
      writeLockHeld = false;
    }
  }

  async function withWriteLock<T>(section: () => Promise<T>): Promise<T> {
    await acquireWriteLock();
    try {
      return await section();
    } finally {
      releaseWriteLock();
    }
  }

  function ensureTaskActive(id: string): void {
    const current = operations()[id];
    if (current === undefined || isTerminal(current) || current.cancel_requested) {
      throw cancelledOperationError();
    }
  }

  function computeActive(): OperationSnapshot | null {
    let best: { id: string; queueRank: number; since: number } | null = null;
    for (const [id, info] of running) {
      const queueRank = info.queueName === "transfer" ? 0 : 1;
      if (
        best === null ||
        queueRank < best.queueRank ||
        (queueRank === best.queueRank && info.since < best.since)
      ) {
        best = { id, queueRank, since: info.since };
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

  function handleEvent(id: string, event: OperationEvent): void {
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
    run: (context: OperationContext) => Promise<unknown>,
    queueName: OperationQueueName,
  ): Promise<void> {
    let registered = false;
    try {
      if (options.registerTask !== undefined) {
        await options.registerTask(id);
        registered = true;
      }
      const afterRegister = operations()[id];
      if (afterRegister === undefined || isTerminal(afterRegister)) {
        return;
      }
      if (afterRegister.cancel_requested) {
        requestCancel(id);
        settle(id, "cancelled", null, cancelledOperationError());
        return;
      }
      const context: OperationContext = {
        id,
        onEvent: (event) => handleEvent(id, event),
        isCancelRequested: () => operations()[id]?.cancel_requested ?? false,
        runWithWriteLock: async <T>(section: () => Promise<T>): Promise<T> => {
          if (queueName === "maintenance") {
            ensureTaskActive(id);
            return await section();
          }
          await acquireWriteLock();
          try {
            ensureTaskActive(id);
            return await section();
          } finally {
            releaseWriteLock();
          }
        },
      };
      const result = await run(context);
      settle(id, "succeeded", result, null);
    } catch (error) {
      const failure = toAppError(error);
      settle(id, failure.code === "CANCELLED" ? "cancelled" : "failed", null, failure);
    } finally {
      if (registered && options.unregisterTask !== undefined) {
        try {
          await options.unregisterTask(id);
        } catch {
          // Unregistering a task's cancellation token must never change the operation outcome.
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

  async function drainQueue(queueName: OperationQueueName): Promise<void> {
    if (draining[queueName]) return;
    draining[queueName] = true;
    try {
      while (true) {
        const id = queues[queueName][0];
        if (id === undefined) break;
        queues[queueName].shift();
        const run = pendingRuns.get(id);
        pendingRuns.delete(id);
        if (queueName === "maintenance") {
          await acquireWriteLock();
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
          running.set(id, { queueName, since: Date.now() });
          update(id, { ...current, state: "running", updated_at: Date.now() });
          await execute(id, run, queueName);
        } finally {
          if (queueName === "maintenance") {
            releaseWriteLock();
          }
        }
      }
    } finally {
      draining[queueName] = false;
    }
  }

  function scheduleQueue(queueName: OperationQueueName): void {
    void Promise.resolve().then(() => drainQueue(queueName));
  }

  function start<T>(input: StartOperationInput<T>): string {
    const id = nextId();
    const queueName = queueNameFor(input.kind);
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
    queues[queueName].push(id);
    pendingRuns.set(id, input.run);
    update(id, snapshot);
    scheduleQueue(queueName);
    return id;
  }

  function requestCancel(id: string): "accepted" | "not_found" | "failed" {
    try {
      options.cancelTask(id);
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
      // A queued operation has not registered its cancellation token yet; drop it from its queue.
      const queueName = queueNameFor(current.kind);
      const queue = queues[queueName];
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

  return { operations, activeOperation, start, cancel, operation, runWithWriteLock: withWriteLock };
}
