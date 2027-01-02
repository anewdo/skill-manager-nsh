import { logError, toAppError } from "../lib/errors";
import type { BackgroundRun } from "../lib/queue";
import type {
  CheckUpdatesReport,
  InstalledSkill,
  OperationContext,
  OperationEvent,
  Settings,
} from "../lib/types";
import {
  planUpdateChecks,
  type UpdateCheckAttempt,
} from "../lib/update-schedule";

const STARTUP_DELAY_MS = 3000;
const FAILURE_RETRY_MS = 30 * 60 * 1000;
const MAX_CHECKS_PER_BATCH = 5;
const BATCH_GAP_MS = 30 * 1000;

export interface UpdateCheckTimers {
  now(): number;
  schedule(callback: () => void, delayMs: number): number;
  cancel(handle: number): void;
}

export type StartupUpdateProgress = { done: number; total: number };

export interface UpdateCheckSchedulerOptions {
  settings(): Settings | null;
  skills(): readonly InstalledSkill[];
  /** Waits for any in-flight Skills refresh so scheduling reads stored check times. */
  awaitSkills(): Promise<void>;
  refreshSkills(): Promise<void>;
  /** Runs one silent check batch inside a background task owned by the queue. */
  runCheck(ids: string[], context: OperationContext): Promise<CheckUpdatesReport>;
  runBackground(
    run: (context: OperationContext) => Promise<CheckUpdatesReport>,
    onEvent: (event: OperationEvent) => void,
  ): BackgroundRun<CheckUpdatesReport>;
  onStartupUpdates(count: number): void;
  onStartupProgress(progress: StartupUpdateProgress | null): void;
  timers?: UpdateCheckTimers;
}

export interface UpdateCheckScheduler {
  /** Starts scheduling and checks due Skills shortly after the initial load finishes. */
  start(ready: Promise<unknown>): void;
  /** Responds to an automatic check setting change. */
  settingsChanged(): void;
  /** 响应前台网络队列从入队至终态的占用。 */
  queueBusyChanged(busy: boolean): void;
  /** Re-evaluates after the loaded Skills changed, so new and recovered ones can be planned. */
  skillsChanged(): void;
}

const defaultTimers: UpdateCheckTimers = {
  now: () => Date.now(),
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  cancel: (handle) => clearTimeout(handle),
};

function waitRefresh(promise: Promise<void> | null): Promise<void> {
  if (promise === null) {
    return Promise.resolve();
  }
  return promise.then(
    () => undefined,
    () => undefined,
  );
}

/** Runs silent background update checks for stale remote Skills. */
export function createUpdateCheckScheduler(
  options: UpdateCheckSchedulerOptions,
): UpdateCheckScheduler {
  const timers = options.timers ?? defaultTimers;
  const ledger = new Map<string, UpdateCheckAttempt>();
  let started = false;
  let ready = false;
  let queueBusy = false;
  let running = false;
  let generation = 0;
  let timer: number | null = null;
  let startupReadyAt: number | null = null;
  let batchNotBefore = 0;
  let activeRun: BackgroundRun<CheckUpdatesReport> | null = null;
  let startupPending: Set<string> | null = null;
  let startupAvailable = 0;
  let startupTotal = 0;
  let startupProgress: StartupUpdateProgress | null = null;

  function syncStartupProgress(): void {
    if (startupPending?.size === 0) startupPending = null;
    const next = startupPending !== null && startupTotal > 0
      ? { done: startupTotal - startupPending.size, total: startupTotal }
      : null;
    if (next?.done === startupProgress?.done && next?.total === startupProgress?.total) return;
    startupProgress = next;
    options.onStartupProgress(next);
  }

  function clearTimer(): void {
    if (timer !== null) {
      timers.cancel(timer);
      timer = null;
    }
  }

  function pruneLedger(skills: readonly InstalledSkill[]): void {
    const known = new Set(skills.map((skill) => skill.id));
    for (const id of [...ledger.keys()]) {
      if (!known.has(id)) {
        ledger.delete(id);
      }
    }
  }

  function recordReport(
    report: CheckUpdatesReport,
    attemptedIds: readonly string[],
    runStartedAt: number,
  ): void {
    const now = timers.now();
    const reported = new Set<string>();
    const previousAvailable = startupAvailable;
    for (const item of report.checked) {
      if (startupPending?.delete(item.id) && item.update_state === "available") startupAvailable++;
      reported.add(item.id);
      const previous = ledger.get(item.id);
      const checkedAt =
        previous?.checkedAt === undefined || previous.checkedAt === null
          ? item.checked_at
          : Math.max(previous.checkedAt, item.checked_at);
      ledger.set(item.id, {
        checkedAt,
        retryAt: null,
        lastAttemptAt: item.checked_at,
      });
    }
    if (startupAvailable > previousAvailable) options.onStartupUpdates(startupAvailable);
    for (const failure of report.failed) {
      startupPending?.delete(failure.id);
      logError(failure.error, `update-check skill=${failure.id}`);
      reported.add(failure.id);
      const previous = ledger.get(failure.id);
      ledger.set(failure.id, {
        checkedAt: previous?.checkedAt ?? null,
        retryAt: now + FAILURE_RETRY_MS,
        lastAttemptAt: now,
      });
    }
    if (report.cancelled) {
      return;
    }
    for (const id of attemptedIds) {
      if (reported.has(id)) {
        continue;
      }
      startupPending?.delete(id);
      const previous = ledger.get(id);
      ledger.set(id, {
        checkedAt: Math.max(previous?.checkedAt ?? 0, runStartedAt),
        retryAt: previous?.retryAt ?? null,
        lastAttemptAt: now,
      });
    }
  }

  function recordBatchFailure(ids: readonly string[], at: number): void {
    const retryAt = at + FAILURE_RETRY_MS;
    for (const id of ids) {
      startupPending?.delete(id);
      const previous = ledger.get(id);
      ledger.set(id, {
        checkedAt: previous?.checkedAt ?? null,
        retryAt,
        lastAttemptAt: at,
      });
    }
  }

  async function run(ids: string[]): Promise<void> {
    running = true;
    clearTimer();
    const runStartedAt = timers.now();
    const refresh: { promise: Promise<void> | null } = { promise: null };
    try {
      const handle = options.runBackground(
        (context) => {
          if (startupPending !== null && startupTotal === 0) {
            startupTotal = startupPending.size;
            syncStartupProgress();
          }
          return options.runCheck(ids, context);
        },
        (event) => {
          if (event.type === "library-metadata-changed") {
            refresh.promise = options.refreshSkills();
          }
        },
      );
      activeRun = handle;
      const outcome = await handle.outcome;
      await waitRefresh(refresh.promise);
      if (outcome.status === "completed") {
        recordReport(outcome.value, ids, runStartedAt);
        if (!outcome.value.cancelled) {
          batchNotBefore = timers.now() + BATCH_GAP_MS;
        }
      }
    } catch (error) {
      const failure = toAppError(error);
      if (failure.code !== "CANCELLED") {
        logError(failure, "update-check batch");
        recordBatchFailure(ids, timers.now());
        batchNotBefore = timers.now() + BATCH_GAP_MS;
      }
      await waitRefresh(refresh.promise);
    } finally {
      activeRun = null;
      running = false;
      syncStartupProgress();
      void reconcile();
    }
  }

  async function reconcile(): Promise<void> {
    const token = ++generation;
    clearTimer();
    if (!started || !ready) {
      return;
    }
    const current = options.settings();
    if (current === null || !current.autoCheckUpdates) {
      startupPending = null;
      syncStartupProgress();
      activeRun?.cancel();
      return;
    }
    if (queueBusy || running) {
      return;
    }
    try {
      await options.awaitSkills();
    } catch {
      // Scheduling falls back to the Skills already loaded in the store.
    }
    if (token !== generation) {
      return;
    }
    if (!started || !ready || queueBusy || running) {
      return;
    }
    const latest = options.settings();
    if (latest === null || !latest.autoCheckUpdates) {
      startupPending = null;
      syncStartupProgress();
      activeRun?.cancel();
      return;
    }
    const currentSkills = options.skills();
    pruneLedger(currentSkills);
    const now = timers.now();
    const plan = planUpdateChecks(currentSkills, latest.updateCheckIntervalHours, now, ledger);
    // 启动时到期的条目可能已被手动检查、删除，或因失败进入退避期。
    if (startupPending !== null) {
      const due = new Set(plan.ids);
      for (const id of startupPending) {
        if (!due.has(id)) startupPending.delete(id);
      }
      syncStartupProgress();
    }
    const notBefore = Math.max(startupReadyAt ?? 0, batchNotBefore);
    if (plan.ids.length > 0 && now >= notBefore) {
      void run(plan.ids.slice(0, MAX_CHECKS_PER_BATCH));
      return;
    }
    const dueAt = plan.ids.length > 0 ? now : plan.nextAt;
    if (dueAt !== null) {
      const delay = Math.max(dueAt, notBefore) - now;
      timer = timers.schedule(() => {
        timer = null;
        void reconcile();
      }, delay);
    }
  }

  return {
    start(readyPromise) {
      if (started) {
        return;
      }
      started = true;
      const onReady = (): void => {
        if (!started) {
          return;
        }
        ready = true;
        const current = options.settings();
        if (current?.autoCheckUpdates) {
          startupPending = new Set(planUpdateChecks(options.skills(), current.updateCheckIntervalHours, timers.now()).ids);
        }
        startupReadyAt = timers.now() + STARTUP_DELAY_MS;
        void reconcile();
      };
      void readyPromise.then(onReady, onReady);
    },
    settingsChanged() {
      if (!started) {
        return;
      }
      ledger.clear();
      batchNotBefore = 0;
      void reconcile();
    },
    queueBusyChanged(busy) {
      if (!started) {
        return;
      }
      queueBusy = busy;
      void reconcile();
    },
    skillsChanged() {
      if (!started) {
        return;
      }
      void reconcile();
    },
  };
}
