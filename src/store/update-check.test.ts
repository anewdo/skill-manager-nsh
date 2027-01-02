import { expect, test } from "nsh/test";
import { createOperationQueue } from "../lib/queue";
import type {
  CheckUpdatesReport,
  InstalledSkill,
  OperationTaskContext,
  Settings,
  SkillSource,
} from "../lib/types";
import {
  createUpdateCheckScheduler,
  type StartupUpdateProgress,
  type UpdateCheckTimers,
} from "./update-check";

const HOUR = 60 * 60 * 1000;
const RETRY_MS = 30 * 60 * 1000;
const BATCH_GAP_MS = 30 * 1000;
const START = 1_000_000;

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    language: "zh_cn",
    theme: "system",
    proxy: { mode: "system", customUrl: null },
    githubMirror: { enabled: false, url: "https://gh-proxy.com" },
    showMarketAvatars: true,
    hiddenAgents: [],
    agentOrder: [],
    deployMode: "link",
    autoCheckUpdates: true,
    updateCheckIntervalHours: 3,
    projectHistory: [],
    ...overrides,
  };
}

function source(): SkillSource {
  return {
    sourceType: "github",
    sourceKey: "github:owner/repo/skills/one",
    repository: "owner/repo",
    subpath: "skills/one",
    url: "https://github.com/owner/repo.git",
  };
}

function skill(
  id: string,
  displayName: string,
  overrides: Partial<InstalledSkill> = {},
): InstalledSkill {
  return {
    id,
    displayName: displayName,
    rootRelpath: id,
    rootKey: id,
    source: source(),
    installedRevision: null,
    remoteRevision: null,
    baselineHash: "hash",
    protectionHash: null,
    currentHash: "hash",
    localState: "clean",
    updateState: "unknown",
    updateCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastError: null,
    ...overrides,
  };
}

async function flush(times = 20): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

function createClock(start = START) {
  let current = start;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const api: UpdateCheckTimers = {
    now: () => current,
    schedule(callback, delayMs) {
      const handle = nextHandle;
      nextHandle += 1;
      timers.set(handle, { at: current + delayMs, callback });
      return handle;
    },
    cancel(handle) {
      timers.delete(handle);
    },
  };

  async function advance(durationMs: number): Promise<void> {
    const target = current + durationMs;
    while (true) {
      await flush();
      let next: [number, { at: number; callback: () => void }] | null = null;
      for (const [handle, timer] of timers) {
        if (
          timer.at <= target &&
          (next === null ||
            timer.at < next[1].at ||
            (timer.at === next[1].at && handle < next[0]))
        ) {
          next = [handle, timer];
        }
      }
      if (next === null) {
        break;
      }
      timers.delete(next[0]);
      current = next[1].at;
      next[1].callback();
    }
    current = target;
    await flush();
  }

  return {
    api,
    advance,
    now: () => current,
    pending: () => [...timers.values()].map((timer) => ({ at: timer.at })),
  };
}

interface PendingCheck {
  ids: string[];
  isCancelRequested(): boolean;
  resolve(report: CheckUpdatesReport): void;
  reject(error: unknown): void;
}

function createHarness(initialSettings: Settings, initialSkills: InstalledSkill[]) {
  const clock = createClock();
  let currentSettings: Settings | null = initialSettings;
  let currentSkills = [...initialSkills];
  const checks: PendingCheck[] = [];
  const startupUpdates: number[] = [];
  const startupProgress: (StartupUpdateProgress | null)[] = [];
  let readyResolve!: () => void;
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });

  const queue = createOperationQueue({
    cancelTask: () => {},
    onNetworkBusyChange: (busy) => scheduler.queueBusyChanged(busy),
  });
  const scheduler = createUpdateCheckScheduler({
    settings: () => currentSettings,
    skills: () => currentSkills,
    awaitSkills: () => Promise.resolve(),
    refreshSkills: () => Promise.resolve(),
    runCheck: (ids, context) =>
      new Promise<CheckUpdatesReport>((resolve, reject) => {
        checks.push({
          ids: [...ids],
          isCancelRequested: () => context.isCancelRequested(),
          resolve,
          reject,
        });
      }),
    runBackground: (run, onEvent) => queue.runBackground(run, onEvent),
    onStartupUpdates: (count) => startupUpdates.push(count),
    onStartupProgress: (progress) => startupProgress.push(progress),
    timers: clock.api,
  });

  return {
    scheduler,
    queue,
    clock,
    checks,
    startupUpdates,
    startupProgress,
    ready,
    readyResolve,
    setSettings(value: Settings | null) {
      currentSettings = value;
    },
    setSkills(value: InstalledSkill[]) {
      currentSkills = value;
    },
  };
}

test("starts after the startup delay and checks at exact interval boundaries", async () => {
  const harness = createHarness(settings(), [skill("remote", "remote")]);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();

  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([START + 3000]);
  await harness.clock.advance(2999);
  expect(harness.checks.length).toBe(0);
  expect(harness.startupProgress).toEqual([]);
  await harness.clock.advance(1);
  expect(harness.checks.length).toBe(1);
  expect(harness.checks[0].ids).toEqual(["remote"]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 1 }]);

  const checkedAt = harness.clock.now();
  harness.checks[0].resolve({
    checked: [
      {
        id: "remote",
        display_name: "remote",
        update_state: "available",
        remote_revision: "rev",
        checked_at: checkedAt,
      },
    ],
    failed: [],
    cancelled: false,
  });
  await flush();

  expect(harness.startupUpdates).toEqual([1]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 1 }, null]);
  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([checkedAt + 3 * HOUR]);
  await harness.clock.advance(3 * HOUR - 1);
  expect(harness.checks.length).toBe(1);
  await harness.clock.advance(1);
  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["remote"]);
  harness.checks[1].resolve({ checked: [{ id: "remote", display_name: "remote", update_state: "available",
    remote_revision: "rev2", checked_at: harness.clock.now() }], failed: [], cancelled: false });
  await flush();
  expect(harness.startupUpdates).toEqual([1]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 1 }, null]);
});

test("silent check failures back off per Skill for thirty minutes", async () => {
  const harness = createHarness(settings(), [skill("remote", "remote")]);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(1);

  const failedAt = harness.clock.now();
  harness.checks[0].resolve({
    checked: [],
    failed: [
      {
        id: "remote",
        error: { code: "NETWORK", message: "offline", retryable: true },
      },
    ],
    cancelled: false,
  });
  await flush();

  expect(harness.startupUpdates).toEqual([]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 1 }, null]);
  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([failedAt + RETRY_MS]);
  await harness.clock.advance(RETRY_MS);
  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["remote"]);
  harness.checks[1].resolve({ checked: [{ id: "remote", display_name: "remote", update_state: "available",
    remote_revision: "rev", checked_at: harness.clock.now() }], failed: [], cancelled: false });
  await flush();
  expect(harness.startupUpdates).toEqual([]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 1 }, null]);
});

test("a queue idle wakeup during a running check is not lost", async () => {
  const harness = createHarness(settings(), [
    skill("one", "one"),
    skill("two", "two"),
  ]);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(1);
  expect(harness.checks[0].ids).toEqual(["one", "two"]);

  harness.scheduler.queueBusyChanged(true);
  harness.scheduler.queueBusyChanged(false);
  await flush();

  const checkedAt = harness.clock.now();
  harness.checks[0].resolve({
    checked: [
      {
        id: "one",
        display_name: "one",
        update_state: "up_to_date",
        remote_revision: "rev",
        checked_at: checkedAt,
      },
    ],
    failed: [],
    cancelled: true,
  });
  await flush();

  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["two"]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 2 }, { done: 1, total: 2 }]);
  harness.checks[1].resolve({ checked: [], failed: [], cancelled: false });
  await flush();
  expect(harness.startupUpdates).toEqual([]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 2 }, { done: 1, total: 2 }, null]);
});

test("disabling auto checks cancels the active run and re-enabling resumes", async () => {
  const harness = createHarness(settings(), [skill("remote", "remote")]);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(1);

  harness.setSettings(settings({ autoCheckUpdates: false }));
  harness.scheduler.settingsChanged();
  await flush();
  expect(harness.checks[0].isCancelRequested()).toBe(true);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 1 }, null]);
  harness.checks[0].reject({
    code: "CANCELLED",
    message: "operation was cancelled",
    retryable: false,
  });
  await flush();
  expect(harness.clock.pending().length).toBe(0);

  harness.setSettings(settings());
  harness.scheduler.settingsChanged();
  await flush();
  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["remote"]);
  harness.checks[1].resolve({ checked: [{ id: "remote", display_name: "remote", update_state: "available",
    remote_revision: "rev", checked_at: harness.clock.now() }], failed: [], cancelled: false });
  await flush();
  expect(harness.startupUpdates).toEqual([]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 1 }, null]);
});

test("scheduler waits while the queue is busy and checks once it becomes idle", async () => {
  const harness = createHarness(settings(), [skill("remote", "remote")]);
  harness.scheduler.start(harness.ready);
  harness.scheduler.queueBusyChanged(true);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(0);
  expect(harness.clock.pending().length).toBe(0);
  expect(harness.startupProgress).toEqual([]);

  harness.scheduler.queueBusyChanged(false);
  await flush();
  expect(harness.checks.length).toBe(1);
  expect(harness.checks[0].ids).toEqual(["remote"]);
  harness.checks[0].resolve({ checked: [], failed: [], cancelled: false });
  await flush();
});

test("local work permits background checks, network queueing interrupts, and draining resumes remaining Skills", async () => {
  const harness = createHarness(settings(), [skill("one", "one"), skill("two", "two")]);
  let finishLocal!: () => void;
  let localContext!: OperationTaskContext;
  const local = harness.queue.start({ kind: "import_local", run: (task) => {
    localContext = task;
    return new Promise<void>((resolve) => { finishLocal = resolve; });
  } });
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(1);
  expect(harness.queue.operation(local)?.state).toBe("running");
  localContext.onEvent({ type: "progress", progress: { phase: "preparing", cancellable: true } });
  await flush();
  expect(harness.checks[0].isCancelRequested()).toBe(false);

  let finishNetwork!: () => void;
  let finishNext!: () => void;
  harness.queue.start({ kind: "install", run: () => new Promise<void>((resolve) => { finishNetwork = resolve; }) });
  const next = harness.queue.start({ kind: "check_updates",
    run: () => new Promise<void>((resolve) => { finishNext = resolve; }),
  });
  expect(harness.checks[0].isCancelRequested()).toBe(true);
  const checkedAt = harness.clock.now();
  harness.checks[0].resolve({ checked: [{ id: "one", display_name: "one", update_state: "available",
    remote_revision: "rev", checked_at: checkedAt }], failed: [], cancelled: true });
  await flush();
  expect(harness.checks.length).toBe(1);
  expect(harness.startupUpdates).toEqual([1]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 2 }, { done: 1, total: 2 }]);
  finishNetwork();
  await flush();
  expect(harness.queue.operation(next)?.state).toBe("running");
  expect(harness.checks.length).toBe(1);
  finishNext();
  await flush();
  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["two"]);
  expect(harness.queue.operation(local)?.state).toBe("running");
  harness.checks[1].resolve({ checked: [{ id: "two", display_name: "two", update_state: "available",
    remote_revision: "rev", checked_at: harness.clock.now() }], failed: [], cancelled: false });
  finishLocal();
  await flush();
  expect(harness.startupUpdates).toEqual([1, 2]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 2 }, { done: 1, total: 2 }, null]);
});

test("startup checks are bounded into batches with a pause between them", async () => {
  const skills = Array.from({ length: 7 }, (_, index) =>
    skill(`s${index + 1}`, `s${index + 1}`),
  );
  const harness = createHarness(settings(), [
    ...skills,
    skill("current", "current", { updateState: "available", updateCheckedAt: START }),
  ]);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(1);
  expect(harness.checks[0].ids).toEqual(["s1", "s2", "s3", "s4", "s5"]);

  const firstCheckedAt = harness.clock.now();
  harness.checks[0].resolve({
    checked: ["s1", "s2", "s3", "s4", "s5"].map((id, index) => ({
      id,
      display_name: id,
      update_state: index < 3 ? "available" as const : "up_to_date" as const,
      remote_revision: "rev",
      checked_at: firstCheckedAt,
    })),
    failed: [],
    cancelled: false,
  });
  await flush();

  expect(harness.startupUpdates).toEqual([3]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 7 }, { done: 5, total: 7 }]);
  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([
    firstCheckedAt + BATCH_GAP_MS,
  ]);
  await harness.clock.advance(BATCH_GAP_MS - 1);
  expect(harness.checks.length).toBe(1);
  expect(harness.startupUpdates).toEqual([3]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 7 }, { done: 5, total: 7 }]);
  await harness.clock.advance(1);
  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["s6", "s7"]);

  const secondCheckedAt = harness.clock.now();
  harness.checks[1].resolve({
    checked: ["s6", "s7"].map((id) => ({
      id,
      display_name: id,
      update_state: "available" as const,
      remote_revision: "rev",
      checked_at: secondCheckedAt,
    })),
    failed: [],
    cancelled: false,
  });
  await flush();
  expect(harness.startupUpdates).toEqual([3, 5]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 7 }, { done: 5, total: 7 }, null]);
  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([
    START + 3 * HOUR,
  ]);
});

test("a successful Skills refresh wakes scheduling after the initial library is empty", async () => {
  const harness = createHarness(settings(), []);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(0);
  expect(harness.clock.pending().length).toBe(0);

  harness.setSkills([skill("late", "late")]);
  harness.scheduler.skillsChanged();
  await flush();
  expect(harness.checks.length).toBe(1);
  expect(harness.checks[0].ids).toEqual(["late"]);
  harness.checks[0].resolve({ checked: [{ id: "late", display_name: "late", update_state: "available",
    remote_revision: "rev", checked_at: harness.clock.now() }], failed: [], cancelled: false });
  await flush();
  expect(harness.startupUpdates).toEqual([]);
  expect(harness.startupProgress).toEqual([]);
});

test("startup summary ignores Skills added between batches", async () => {
  const skills = Array.from({ length: 6 }, (_, index) => skill(`s${index + 1}`, `s${index + 1}`));
  const harness = createHarness(settings(), skills);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await harness.clock.advance(3000);
  harness.checks[0].resolve({
    checked: harness.checks[0].ids.map((id) => ({ id, display_name: id, update_state: "available" as const,
      remote_revision: "rev", checked_at: harness.clock.now() })),
    failed: [], cancelled: false,
  });
  await flush();
  harness.setSkills([...skills, skill("added", "added")]);
  harness.scheduler.skillsChanged();
  await flush();
  expect(harness.startupUpdates).toEqual([5]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 6 }, { done: 5, total: 6 }]);
  await harness.clock.advance(BATCH_GAP_MS);
  expect(harness.checks[1].ids).toEqual(["added", "s6"]);
  harness.checks[1].resolve({
    checked: harness.checks[1].ids.map((id) => ({ id, display_name: id,
      update_state: id === "added" ? "available" as const : "up_to_date" as const,
      remote_revision: "rev", checked_at: harness.clock.now() })),
    failed: [], cancelled: false,
  });
  await flush();
  expect(harness.startupUpdates).toEqual([5]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 6 }, { done: 5, total: 6 }, null]);
});

test("deleting or manually checking pending startup Skills permits completion without counting stored updates", async () => {
  const skills = Array.from({ length: 7 }, (_, index) => skill(`s${index + 1}`, `s${index + 1}`));
  const harness = createHarness(settings(), skills);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await harness.clock.advance(3000);
  harness.checks[0].resolve({
    checked: harness.checks[0].ids.map((id) => ({ id, display_name: id, update_state: "available" as const,
      remote_revision: "rev", checked_at: harness.clock.now() })),
    failed: [], cancelled: false,
  });
  await flush();
  expect(harness.startupUpdates).toEqual([5]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 7 }, { done: 5, total: 7 }]);
  harness.setSkills([...skills.slice(0, 5), skill("s7", "s7", {
    updateState: "available", updateCheckedAt: harness.clock.now(),
  })]);
  harness.scheduler.skillsChanged();
  await flush();
  expect(harness.checks.length).toBe(1);
  expect(harness.startupUpdates).toEqual([5]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 7 }, { done: 5, total: 7 }, null]);
});

test("startup with no due Skills or disabled automatic checking never reports later available results", async () => {
  for (const enabled of [true, false]) {
    const harness = createHarness(settings({ autoCheckUpdates: enabled }), [skill("remote", "remote", {
      updateState: "available", updateCheckedAt: enabled ? START : null,
    })]);
    harness.scheduler.start(harness.ready);
    harness.readyResolve();
    await harness.clock.advance(3000);
    expect(harness.checks).toEqual([]);
    expect(harness.startupUpdates).toEqual([]);
    expect(harness.startupProgress).toEqual([]);
    if (enabled) {
      await harness.clock.advance(3 * HOUR);
    } else {
      harness.setSettings(settings());
      harness.scheduler.settingsChanged();
      await flush();
    }
    expect(harness.checks.length).toBe(1);
    harness.checks[0].resolve({ checked: [{ id: "remote", display_name: "remote", update_state: "available",
      remote_revision: "rev", checked_at: harness.clock.now() }], failed: [], cancelled: false });
    await flush();
    expect(harness.startupUpdates).toEqual([]);
    expect(harness.startupProgress).toEqual([]);
  }
});

test("failed startup batches advance progress and leave later automatic retries silent", async () => {
  const skills = Array.from({ length: 6 }, (_, index) => skill(`s${index + 1}`, `s${index + 1}`));
  const harness = createHarness(settings(), skills);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await harness.clock.advance(3000);
  harness.checks[0].reject({ code: "NETWORK", message: "offline", retryable: true });
  await flush();
  expect(harness.startupUpdates).toEqual([]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 6 }, { done: 5, total: 6 }]);
  await harness.clock.advance(BATCH_GAP_MS);
  expect(harness.checks[1].ids).toEqual(["s6"]);
  harness.checks[1].resolve({ checked: [{ id: "s6", display_name: "s6", update_state: "up_to_date",
    remote_revision: "rev", checked_at: harness.clock.now() }], failed: [], cancelled: false });
  await flush();
  expect(harness.startupProgress).toEqual([{ done: 0, total: 6 }, { done: 5, total: 6 }, null]);
  await harness.clock.advance(RETRY_MS - BATCH_GAP_MS);
  expect(harness.checks[2].ids).toEqual(["s1", "s2", "s3", "s4", "s5"]);
  harness.checks[2].resolve({
    checked: harness.checks[2].ids.map((id) => ({ id, display_name: id, update_state: "available" as const,
      remote_revision: "rev", checked_at: harness.clock.now() })), failed: [], cancelled: false,
  });
  await flush();
  expect(harness.startupUpdates).toEqual([]);
  expect(harness.startupProgress).toEqual([{ done: 0, total: 6 }, { done: 5, total: 6 }, null]);
});
