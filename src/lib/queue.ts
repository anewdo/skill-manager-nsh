import { signal, type Signal } from "nsh";
import { toAppError } from "./errors";
import {
  createKeyedLockManager,
  LIBRARY_WRITE_KEY,
  type WriteLockSet,
} from "./write-locks";
import type {
  AppError,
  OperationKind,
  OperationLabel,
  OperationSnapshot,
  OperationOutcome,
  OperationTerminal,
  OperationContext,
  OperationTaskContext,
  OperationEvent,
  OperationChange,
  SkillSource,
} from "./types";

export interface OperationQueueOptions {
  /** Requests native cancellation for an operation that is still queued or running. */
  cancelTask(id: string): void;
  /** Registers the cancellation token shared by the operation task's native primitives. */
  registerTask?(id: string): void;
  /** Unregisters the operation task's cancellation token after the operation finishes. */
  unregisterTask?(id: string): void;
  onProgress?(snapshot: OperationSnapshot): void;
  onTerminal?(snapshot: OperationTerminal): void;
  onCancelFailed?(error: AppError): void;
  /** 网络任务从入队至终态占用前台网络队列。 */
  onNetworkBusyChange?(busy: boolean): void;
}

interface OperationInput<T> {
  label?: OperationLabel;
  readonly installSource?: SkillSource;
  readonly deploymentAgentKeys?: readonly string[];
  readonly updatingSkillIds?: readonly string[];
  /** Called once when the operation reaches a terminal state. */
  onTerminal?(snapshot: OperationTerminal<T>): void;
}

/** 整程持锁和局部提交锁分别通过上下文约束，避免嵌套申请。 */
export type StartOperationInput<T> = OperationInput<T> & (
  | {
    kind: "delete" | "rename" | "deploy" | "undeploy" | "clear_dangling_link" | "preset_sync";
    locks: WriteLockSet;
    run: (context: OperationTaskContext) => Promise<T>;
  }
  | {
    kind: "install" | "import_url" | "check_updates" | "apply_update" | "import_local";
    locks?: never;
    run: (context: OperationContext) => Promise<T>;
  }
);

/** What one background run settled as. */
export type BackgroundOutcome<T> =
  | { status: "completed"; value: T }
  | { status: "cancelled" };

/** 不进入任务列表、向前台网络任务让位的后台任务。 */
export interface BackgroundRun<T> {
  /** Requests cancellation of a queued or running background task. */
  cancel(): void;
  /** Resolves after the task and its native cancellation token are fully cleaned up. */
  readonly outcome: Promise<BackgroundOutcome<T>>;
}

export interface OperationQueue {
  readonly operations: Signal<Record<string, OperationSnapshot>>;
  start<T>(input: StartOperationInput<T>, onChange?: (event: OperationChange) => void): string;
  cancel(id: string): void;
  dismissFailed(id: string): void;
  operation(id: string): OperationSnapshot | null;
  /** Acquires the given write locks (default: library write lock) and runs a standalone write section. */
  runWithWriteLock<T>(section: () => Promise<T>, locks?: WriteLockSet): Promise<T>;
  /** 后台任务向排队或运行中的前台网络任务让位。 */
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

function isNetworkKind(kind: OperationKind): boolean {
  return kind === "install" || kind === "import_url" ||
    kind === "check_updates" || kind === "apply_update";
}

let nextSequence = 0;

function nextId(): string {
  nextSequence += 1;
  return `${Date.now().toString(36)}-${nextSequence.toString(36)}`;
}

export function cancelledOperationError(): AppError {
  return { code: "CANCELLED", message: "operation was cancelled", retryable: false };
}

/** 前台网络 FIFO 与按资源互斥的本地任务共用执行和终态流程。 */
export function createOperationQueue(options: OperationQueueOptions): OperationQueue {
  const operations = signal<Record<string, OperationSnapshot>>({});
  const pendingRuns = new Map<string, StartOperationInput<unknown> & {
    onChange?: (event: OperationChange) => void;
  }>();
  const terminalHandlers = new Map<string, (snapshot: OperationTerminal) => void>();
  const networkQueue: string[] = [];
  let draining = false;
  let networkBusy = false;
  const lockCancellations = new Map<string, AbortController>();
  const backgroundEntries = new Set<{ cancel(): void }>();
  const lockManager = createKeyedLockManager();

  async function withLockSet<T>(
    section: () => Promise<T>, locks?: WriteLockSet, signal?: AbortSignal,
  ): Promise<T> {
    const release = await lockManager.acquire(locks ?? { exclusive: [LIBRARY_WRITE_KEY] }, signal);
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

  function cancelBackgroundRuns(): void {
    for (const entry of [...backgroundEntries]) {
      entry.cancel();
    }
  }

  function update(id: string, next: OperationSnapshot): void {
    operations.set({ ...operations(), [id]: next });
    const busy = Object.values(operations()).some(
      (operation) => !isTerminal(operation) && isNetworkKind(operation.kind),
    );
    if (busy !== networkBusy) {
      networkBusy = busy;
      if (busy) cancelBackgroundRuns();
      options.onNetworkBusyChange?.(busy);
    }
  }

  function settle(id: string, outcome: OperationOutcome): void {
    const current = operations()[id];
    if (current === undefined || isTerminal(current)) {
      return;
    }
    const next: OperationTerminal = {
      ...current,
      ...outcome,
      updated_at: Date.now(),
    };
    update(id, next);
    const handler = terminalHandlers.get(id);
    terminalHandlers.delete(id);
    try {
      options.onTerminal?.(next);
      handler?.(next);
    } finally {
      if (next.state !== "failed") release(id);
    }
  }

  function release(id: string): void {
    const remaining = { ...operations() };
    delete remaining[id];
    operations.set(remaining);
  }

  function dismissFailed(id: string): void {
    if (operations()[id]?.state === "failed") release(id);
  }

  function handleEvent(id: string, event: OperationEvent, onChange?: (event: OperationChange) => void): void {
    if (event.type !== "progress") {
      onChange?.(event);
      return;
    }
    const current = operations()[id];
    if (current?.state !== "running") {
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

  async function execute(id: string): Promise<void> {
    const input = pendingRuns.get(id);
    pendingRuns.delete(id);
    if (input === undefined) return;
    let registered = false;
    const cancellation = new AbortController();
    lockCancellations.set(id, cancellation);
    let release: (() => void) | undefined;
    try {
      if (input.locks !== undefined) {
        release = await lockManager.acquire(input.locks, cancellation.signal);
      }
      const current = operations()[id];
      if (current === undefined || isTerminal(current)) return;
      update(id, { ...current, state: "running", updated_at: Date.now() });
      if (options.registerTask !== undefined) {
        options.registerTask(id);
        registered = true;
      }
      const context: OperationTaskContext = {
        id,
        signal: cancellation.signal,
        onEvent: (event) => handleEvent(id, event, input.onChange),
        isCancelRequested: () => operations()[id]?.cancel_requested ?? false,
      };
      const result = input.locks !== undefined
        ? await input.run(context)
        : await input.run({
          ...context,
          runWithWriteLock: (section, locks) => withLockSet(async () => {
            ensureTaskActive(id);
            return await section();
          }, locks, cancellation.signal),
        });
      settle(id, { state: "succeeded", result, error: null });
    } catch (error) {
      const failure = toAppError(error);
      settle(id, { state: failure.code === "CANCELLED" ? "cancelled" : "failed", result: null, error: failure });
    } finally {
      release?.();
      lockCancellations.delete(id);
      if (registered) options.unregisterTask?.(id);
    }
  }

  async function drainNetworkQueue(): Promise<void> {
    if (draining) return;
    draining = true;
    try {
      let id: string | undefined;
      while ((id = networkQueue.shift()) !== undefined) {
        await execute(id);
      }
    } finally {
      draining = false;
    }
  }

  function start<T>(input: StartOperationInput<T>, onChange?: (event: OperationChange) => void): string {
    const id = nextId();
    const now = Date.now();
    const snapshot: OperationSnapshot = {
      id,
      kind: input.kind,
      state: "queued",
      cancel_requested: false,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.installSource !== undefined ? { installSource: input.installSource } : {}),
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
    pendingRuns.set(id, { ...input, ...(onChange !== undefined ? { onChange } : {}) });
    const onTerminal = input.onTerminal;
    if (onTerminal !== undefined) {
      // 异构任务按 id 存储；此回调只接收同一个 run 的终态。
      terminalHandlers.set(id, (snapshot) => onTerminal(snapshot as OperationTerminal<T>));
    }
    update(id, snapshot);
    if (isNetworkKind(input.kind)) {
      networkQueue.push(id);
      void Promise.resolve().then(drainNetworkQueue);
    } else {
      void Promise.resolve().then(() => execute(id));
    }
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
    if (current.state === "queued") {
      // A queued operation has not registered its cancellation token yet; drop it from its queue.
      const index = networkQueue.indexOf(id);
      if (index >= 0) {
        networkQueue.splice(index, 1);
      }
      pendingRuns.delete(id);
      lockCancellations.get(id)?.abort(cancelledOperationError());
      settle(id, { state: "cancelled", result: null, error: cancelledOperationError() });
      return;
    }
    const result = requestCancel(id, options.onCancelFailed);
    if (result === "failed") {
      return;
    }
    update(id, { ...current, cancel_requested: true, updated_at: Date.now() });
    lockCancellations.get(id)?.abort(cancelledOperationError());
  }

  function operation(id: string): OperationSnapshot | null {
    return operations()[id] ?? null;
  }

  function runBackground<T>(
    run: (context: OperationContext) => Promise<T>,
    onEvent?: (event: OperationEvent) => void,
  ): BackgroundRun<T> {
    if (networkBusy) {
      return { cancel: () => {}, outcome: Promise.resolve({ status: "cancelled" }) };
    }
    let registered = false;
    const cancellation = new AbortController();
    const id = `bg-${nextId()}`;
    function cancel(): void {
      if (!backgroundEntries.has(entry) || cancellation.signal.aborted) {
        return;
      }
      cancellation.abort(cancelledOperationError());
      if (registered) requestCancel(id);
    }
    const entry = { cancel };
    backgroundEntries.add(entry);

    const context: OperationContext = {
      id,
      signal: cancellation.signal,
      onEvent: (event) => onEvent?.(event),
      isCancelRequested: () => cancellation.signal.aborted,
      runWithWriteLock: (section, locks) => withLockSet(async () => {
        if (cancellation.signal.aborted) throw cancelledOperationError();
        return await section();
      }, locks, cancellation.signal),
    };

    const outcome = Promise.resolve().then(async (): Promise<BackgroundOutcome<T>> => {
      try {
        if (cancellation.signal.aborted) return { status: "cancelled" };
        if (options.registerTask !== undefined) {
          options.registerTask(id);
          registered = true;
        }
        return { status: "completed", value: await run(context) };
      } catch (error) {
        if (toAppError(error).code === "CANCELLED") return { status: "cancelled" };
        throw error;
      } finally {
        backgroundEntries.delete(entry);
        if (registered) options.unregisterTask?.(id);
      }
    });

    return { cancel, outcome };
  }

  return {
    operations,
    start,
    cancel,
    dismissFailed,
    operation,
    runWithWriteLock: withLockSet,
    runBackground,
  };
}
