import { signal, type Signal } from "nsh";
import { toAppError } from "./errors";
import {
  createKeyedLockManager,
  GLOBAL_LOCK_KEY,
  LIBRARY_WRITE_KEY,
  type WriteLockSet,
} from "./write-locks";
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
  /** The active operation changed, including becoming idle. */
  onActiveChange?(active: OperationSnapshot | null): void;
}

export interface StartOperationInput<T> {
  kind: OperationKind;
  label?: OperationLabel;
  readonly deploymentAgentKeys?: readonly string[];
  readonly updatingSkillIds?: readonly string[];
  /**
   * Write locks held for the whole run. Declaring them schedules the task on the
   * concurrent lane: it stays `queued` only until conflicting keys are free and
   * runs alongside unrelated writes (such as symlinks beside a slow copy).
   * Omitting it uses the legacy serial queue lane for `kind`.
   */
  locks?: WriteLockSet;
  run: (context: OperationContext) => Promise<T>;
  /** Called once when the operation reaches a terminal state. */
  onTerminal?(snapshot: OperationSnapshot): void;
}

/** What one background run settled as. */
export type BackgroundOutcome<T> =
  | { status: "completed"; value: T }
  | { status: "cancelled" };

/** A background task that stays out of the operation list and yields to user operations. */
export interface BackgroundRun<T> {
  /** Requests cancellation; safe while the task is still registering or already finished. */
  cancel(): void;
  /** Resolves after the task and its native cancellation token are fully cleaned up. */
  readonly outcome: Promise<BackgroundOutcome<T>>;
}

export interface OperationQueue {
  readonly operations: Signal<Record<string, OperationSnapshot>>;
  readonly activeOperation: Signal<OperationSnapshot | null>;
  start<T>(input: StartOperationInput<T>): string;
  cancel(id: string): void;
  operation(id: string): OperationSnapshot | null;
  /** Acquires the given write locks (default: library write lock) and runs a standalone write section. */
  runWithWriteLock<T>(section: () => Promise<T>, locks?: WriteLockSet): Promise<T>;
  /** Runs a silent task outside the operation queue; any active user operation cancels it. */
  runBackground<T>(
    run: (context: OperationContext) => Promise<T>,
    onEvent?: (event: OperationEvent) => void,
  ): BackgroundRun<T>;
}

function isTerminal(snapshot: OperationSnapshot): boolean {
  return (
    snapshot.state === "succeeded" || snapshot.state === "failed" || snapshot.state === "cancelled"
  );
}

export function pendingOperations(operations: readonly OperationSnapshot[]): OperationSnapshot[] {
  return operations.filter((operation) => operation.state === "queued" || operation.state === "running");
}

/** 从排队与运行中的任务提取会替换库文件的 Skill。 */
export function updatingSkillIds(operations: readonly OperationSnapshot[]): ReadonlySet<string> {
  return new Set(operations.flatMap((operation) => operation.updatingSkillIds ?? []));
}

function queueNameFor(kind: OperationKind): OperationQueueName {
  return kind === "delete" ||
    kind === "rename" ||
    kind === "deploy" ||
    kind === "undeploy" ||
    kind === "clear_dangling_link" ||
    kind === "preset_sync"
    ? "maintenance"
    : "transfer";
}

let nextSequence = 0;

function nextId(): string {
  nextSequence += 1;
  return `${Date.now().toString(36)}-${nextSequence.toString(36)}`;
}

export function cancelledOperationError(): AppError {
  return { code: "CANCELLED", message: "operation was cancelled", retryable: false };
}

interface TaskControlOptions {
  registerTask?(id: string): Promise<void> | void;
  unregisterTask?(id: string): Promise<void> | void;
  requestCancel(id: string): "accepted" | "not_found" | "failed";
}

/** Registers and cleans up one native cancellation token around a task's run. */
interface TaskControl {
  register(): Promise<void>;
  requestCancel(): "accepted" | "not_found" | "failed";
  unregister(): Promise<void>;
}

function createTaskControl(id: string, options: TaskControlOptions): TaskControl {
  let registered = false;
  let unregistered = false;
  return {
    async register() {
      if (options.registerTask === undefined) {
        return;
      }
      await options.registerTask(id);
      registered = true;
    },
    requestCancel() {
      return options.requestCancel(id);
    },
    async unregister() {
      if (!registered || unregistered || options.unregisterTask === undefined) {
        return;
      }
      unregistered = true;
      try {
        await options.unregisterTask(id);
      } catch {
        // Unregistering a task's cancellation token must never change the operation outcome.
      }
    },
  };
}

/**
 * The app's operation queue: snapshots, a serial transfer lane for downloads,
 * a legacy serial maintenance lane for tasks without `locks`, keyed read/write
 * locks for concurrent folder-level writes, progress and cancellation.
 */
export function createOperationQueue(options: OperationQueueOptions): OperationQueue {
  const operations = signal<Record<string, OperationSnapshot>>({});
  const activeOperation = signal<OperationSnapshot | null>(null);
  const queuedOrder: string[] = [];
  const running = new Map<string, { queueName: OperationQueueName; since: number }>();
  const pendingRuns = new Map<string, (context: OperationContext) => Promise<unknown>>();
  const terminalHandlers = new Map<string, (snapshot: OperationSnapshot) => void>();
  const queues: Record<OperationQueueName, string[]> = { transfer: [], maintenance: [] };
  const draining: Record<OperationQueueName, boolean> = { transfer: false, maintenance: false };
  const taskControls = new Map<string, TaskControl>();
  const backgroundEntries = new Set<{ cancel(): void }>();
  const lockManager = createKeyedLockManager();

  async function withLockSet<T>(section: () => Promise<T>, locks?: WriteLockSet): Promise<T> {
    const release = await lockManager.acquire(locks ?? { exclusive: [LIBRARY_WRITE_KEY] });
    try {
      return await section();
    } finally {
      release();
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

  function cancelBackgroundRuns(): void {
    for (const entry of [...backgroundEntries]) {
      entry.cancel();
    }
  }

  function update(id: string, next: OperationSnapshot): void {
    operations.set({ ...operations(), [id]: next });
    const previous = activeOperation();
    const active = computeActive();
    if (active !== null && (previous?.id ?? null) !== active.id) {
      cancelBackgroundRuns();
    }
    activeOperation.set(active);
    if ((previous?.id ?? null) !== (active?.id ?? null)) {
      options.onActiveChange?.(active);
    }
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
    const handler = terminalHandlers.get(id);
    terminalHandlers.delete(id);
    handler?.(next);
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
    control: TaskControl,
    holdsRunLocks = false,
  ): Promise<void> {
    try {
      await control.register();
      const afterRegister = operations()[id];
      if (afterRegister === undefined || isTerminal(afterRegister)) {
        return;
      }
      if (afterRegister.cancel_requested) {
        control.requestCancel();
        settle(id, "cancelled", null, cancelledOperationError());
        return;
      }
      const context: OperationContext = {
        id,
        onEvent: (event) => handleEvent(id, event),
        isCancelRequested: () => operations()[id]?.cancel_requested ?? false,
        runWithWriteLock: async <T>(
          section: () => Promise<T>,
          locks?: WriteLockSet,
        ): Promise<T> => {
          if (queueName === "maintenance" || holdsRunLocks) {
            ensureTaskActive(id);
            return await section();
          }
          return await withLockSet(async () => {
            ensureTaskActive(id);
            return await section();
          }, locks);
        },
      };
      const result = await run(context);
      settle(id, "succeeded", result, null);
    } catch (error) {
      const failure = toAppError(error);
      settle(id, failure.code === "CANCELLED" ? "cancelled" : "failed", null, failure);
    } finally {
      await control.unregister();
      taskControls.delete(id);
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

  function makeTaskControl(id: string): TaskControl {
    return createTaskControl(id, {
      ...(options.registerTask !== undefined ? { registerTask: options.registerTask } : {}),
      ...(options.unregisterTask !== undefined ? { unregisterTask: options.unregisterTask } : {}),
      requestCancel: (taskId) => requestCancel(taskId, options.onCancelFailed),
    });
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
        let releaseGlobal: (() => void) | null = null;
        if (queueName === "maintenance") {
          releaseGlobal = await lockManager.acquire({ exclusive: [GLOBAL_LOCK_KEY] });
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
          const control = makeTaskControl(id);
          taskControls.set(id, control);
          update(id, { ...current, state: "running", updated_at: Date.now() });
          await execute(id, run, queueName, control);
        } finally {
          releaseGlobal?.();
        }
      }
    } finally {
      draining[queueName] = false;
    }
  }

  function scheduleQueue(queueName: OperationQueueName): void {
    void Promise.resolve().then(() => drainQueue(queueName));
  }

  function scheduleConcurrent<T>(
    id: string,
    kind: OperationKind,
    locks: WriteLockSet,
    run: (context: OperationContext) => Promise<T>,
  ): void {
    void Promise.resolve().then(async () => {
      const release = await lockManager.acquire(locks);
      try {
        const current = operations()[id];
        if (current === undefined || isTerminal(current)) {
          return;
        }
        if (current.cancel_requested) {
          settle(id, "cancelled", null, cancelledOperationError());
          return;
        }
        removeQueued(id);
        const queueName = queueNameFor(kind);
        const control = makeTaskControl(id);
        taskControls.set(id, control);
        running.set(id, { queueName, since: Date.now() });
        update(id, { ...current, state: "running", updated_at: Date.now() });
        await execute(id, run, queueName, control, true);
      } finally {
        release();
      }
    });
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
      ...(input.deploymentAgentKeys !== undefined
        ? { deploymentAgentKeys: input.deploymentAgentKeys }
        : {}),
      ...(input.updatingSkillIds !== undefined ? { updatingSkillIds: input.updatingSkillIds } : {}),
      progress: null,
      result: null,
      error: null,
      created_at: now,
      updated_at: now,
    };
    queuedOrder.push(id);
    if (input.locks !== undefined) {
      // Concurrent lane: pendingRuns and queues stay for serial lanes only.
      if (input.onTerminal !== undefined) {
        terminalHandlers.set(id, input.onTerminal);
      }
      update(id, snapshot);
      scheduleConcurrent(id, input.kind, input.locks, input.run);
      return id;
    }
    queues[queueName].push(id);
    pendingRuns.set(id, input.run);
    if (input.onTerminal !== undefined) {
      terminalHandlers.set(id, input.onTerminal);
    }
    update(id, snapshot);
    scheduleQueue(queueName);
    return id;
  }

  function requestCancel(
    id: string,
    onCancelFailed?: (error: AppError) => void,
  ): "accepted" | "not_found" | "failed" {
    try {
      options.cancelTask(id);
      return "accepted";
    } catch (error) {
      const failure = toAppError(error);
      if (failure.code === "NOT_FOUND") {
        return "not_found";
      }
      onCancelFailed?.(failure);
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
    const control = taskControls.get(id);
    const result =
      control !== undefined
        ? control.requestCancel()
        : requestCancel(id, options.onCancelFailed);
    if (result === "failed") {
      return;
    }
    update(id, { ...current, cancel_requested: true, updated_at: Date.now() });
  }

  function operation(id: string): OperationSnapshot | null {
    return operations()[id] ?? null;
  }

  function runBackground<T>(
    run: (context: OperationContext) => Promise<T>,
    onEvent?: (event: OperationEvent) => void,
  ): BackgroundRun<T> {
    let cancelRequested = false;
    let finalizing = false;
    let resolveOutcome!: (outcome: BackgroundOutcome<T>) => void;
    let rejectOutcome!: (reason: unknown) => void;
    const outcome = new Promise<BackgroundOutcome<T>>((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });
    if (computeActive() !== null) {
      resolveOutcome({ status: "cancelled" });
      return { cancel: () => {}, outcome };
    }
    const id = `bg-${nextId()}`;
    const control = createTaskControl(id, {
      ...(options.registerTask !== undefined ? { registerTask: options.registerTask } : {}),
      ...(options.unregisterTask !== undefined
        ? { unregisterTask: options.unregisterTask }
        : {}),
      requestCancel: (taskId) => requestCancel(taskId),
    });
    function cancel(): void {
      if (finalizing || cancelRequested) {
        return;
      }
      cancelRequested = true;
      control.requestCancel();
    }
    const entry = { cancel };
    backgroundEntries.add(entry);

    async function finalize(settleOutcome: () => void): Promise<void> {
      if (finalizing) {
        return;
      }
      finalizing = true;
      backgroundEntries.delete(entry);
      await control.unregister();
      settleOutcome();
    }

    const context: OperationContext = {
      id,
      onEvent: (event) => onEvent?.(event),
      isCancelRequested: () => cancelRequested,
      runWithWriteLock: async <R>(
        section: () => Promise<R>,
        locks?: WriteLockSet,
      ): Promise<R> => {
        const release = await lockManager.acquire(
          locks ?? { exclusive: [LIBRARY_WRITE_KEY] },
        );
        try {
          if (cancelRequested) {
            throw cancelledOperationError();
          }
          return await section();
        } finally {
          release();
        }
      },
    };

    void (async () => {
      try {
        await control.register();
        if (cancelRequested) {
          control.requestCancel();
          await finalize(() => resolveOutcome({ status: "cancelled" }));
          return;
        }
        try {
          const value = await run(context);
          await finalize(() => resolveOutcome({ status: "completed", value }));
        } catch (error) {
          if (toAppError(error).code === "CANCELLED") {
            await finalize(() => resolveOutcome({ status: "cancelled" }));
          } else {
            await finalize(() => rejectOutcome(error));
          }
        }
      } catch (error) {
        if (cancelRequested) {
          await finalize(() => resolveOutcome({ status: "cancelled" }));
        } else {
          await finalize(() => rejectOutcome(error));
        }
      }
    })();

    return { cancel, outcome };
  }

  return {
    operations,
    activeOperation,
    start,
    cancel,
    operation,
    runWithWriteLock: withLockSet,
    runBackground,
  };
}
