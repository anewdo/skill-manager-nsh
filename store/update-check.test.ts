import { expect, test } from "nsh/test";
import type { BackgroundOutcome, BackgroundRun } from "../lib/queue";
import type {
  CheckUpdatesReport,
  InstalledSkill,
  OperationContext,
  Settings,
  SkillSource,
} from "../lib/types";
import {
  createUpdateCheckScheduler,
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
    proxy: { mode: "system", custom_url: null },
    github_mirror: { enabled: false, url: "https://gh-proxy.com" },
    show_market_avatars: true,
    hidden_agents: [],
    agent_order: [],
    deploy_mode: "link",
    auto_check_updates: true,
    update_check_interval_hours: 3,
    sidebar_workspace_height: 168,
    sidebar_presets_height: 184,
    ...overrides,
  };
}

function source(): SkillSource {
  return {
    source_type: "github",
    source_key: "github:owner/repo/skills/one",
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
    display_name: displayName,
    root_relpath: id,
    root_key: id,
    source: source(),
    installed_revision: null,
    remote_revision: null,
    baseline_hash: "hash",
    current_hash: "hash",
    local_state: "clean",
    update_state: "unknown",
    update_checked_at: null,
    created_at: 1,
    updated_at: 1,
    last_error: null,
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
  let readyResolve!: () => void;
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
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
    runBackground: (run, onEvent) => {
      const state = { cancelRequested: false, settled: false };
      let resolveOutcome!: (outcome: BackgroundOutcome<CheckUpdatesReport>) => void;
      let rejectOutcome!: (reason: unknown) => void;
      const outcome = new Promise<BackgroundOutcome<CheckUpdatesReport>>((resolve, reject) => {
        resolveOutcome = resolve;
        rejectOutcome = reject;
      });
      const context: OperationContext = {
        id: `bg-${checks.length + 1}`,
        onEvent,
        isCancelRequested: () => state.cancelRequested,
        runWithWriteLock: <T>(section: () => Promise<T>) => section(),
      };
      const checkPromise = run(context);
      checkPromise.then(
        (report) => {
          state.settled = true;
          resolveOutcome({ status: "completed", value: report });
        },
        (error: unknown) => {
          state.settled = true;
          if ((error as { code?: string } | null)?.code === "CANCELLED") {
            resolveOutcome({ status: "cancelled" });
          } else {
            rejectOutcome(error);
          }
        },
      );
      const handle: BackgroundRun<CheckUpdatesReport> = {
        cancel() {
          if (state.cancelRequested || state.settled) {
            return;
          }
          state.cancelRequested = true;
        },
        outcome,
      };
      return handle;
    },
    timers: clock.api,
  });

  return {
    scheduler,
    clock,
    checks,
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
  await harness.clock.advance(1);
  expect(harness.checks.length).toBe(1);
  expect(harness.checks[0].ids).toEqual(["remote"]);

  const checkedAt = harness.clock.now();
  harness.checks[0].resolve({
    checked: [
      {
        id: "remote",
        display_name: "remote",
        update_state: "up_to_date",
        remote_revision: "rev",
        checked_at: checkedAt,
      },
    ],
    failed: [],
    cancelled: false,
  });
  await flush();

  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([checkedAt + 3 * HOUR]);
  await harness.clock.advance(3 * HOUR - 1);
  expect(harness.checks.length).toBe(1);
  await harness.clock.advance(1);
  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["remote"]);
  harness.checks[1].resolve({ checked: [], failed: [], cancelled: false });
  await flush();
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

  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([failedAt + RETRY_MS]);
  await harness.clock.advance(RETRY_MS);
  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["remote"]);
  harness.checks[1].resolve({ checked: [], failed: [], cancelled: false });
  await flush();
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
  harness.checks[1].resolve({ checked: [], failed: [], cancelled: false });
  await flush();
});

test("disabling auto checks cancels the active run and re-enabling resumes", async () => {
  const harness = createHarness(settings(), [skill("remote", "remote")]);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(1);

  harness.setSettings(settings({ auto_check_updates: false }));
  harness.scheduler.settingsChanged();
  await flush();
  expect(harness.checks[0].isCancelRequested()).toBe(true);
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
  harness.checks[1].resolve({ checked: [], failed: [], cancelled: false });
  await flush();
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

  harness.scheduler.queueBusyChanged(false);
  await flush();
  expect(harness.checks.length).toBe(1);
  expect(harness.checks[0].ids).toEqual(["remote"]);
  harness.checks[0].resolve({ checked: [], failed: [], cancelled: false });
  await flush();
});

test("startup checks are bounded into batches with a pause between them", async () => {
  const skills = Array.from({ length: 7 }, (_, index) =>
    skill(`s${index + 1}`, `s${index + 1}`),
  );
  const harness = createHarness(settings(), skills);
  harness.scheduler.start(harness.ready);
  harness.readyResolve();
  await flush();
  await harness.clock.advance(3000);
  expect(harness.checks.length).toBe(1);
  expect(harness.checks[0].ids).toEqual(["s1", "s2", "s3", "s4", "s5"]);

  const firstCheckedAt = harness.clock.now();
  harness.checks[0].resolve({
    checked: ["s1", "s2", "s3", "s4", "s5"].map((id) => ({
      id,
      display_name: id,
      update_state: "up_to_date" as const,
      remote_revision: "rev",
      checked_at: firstCheckedAt,
    })),
    failed: [],
    cancelled: false,
  });
  await flush();

  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([
    firstCheckedAt + BATCH_GAP_MS,
  ]);
  await harness.clock.advance(BATCH_GAP_MS - 1);
  expect(harness.checks.length).toBe(1);
  await harness.clock.advance(1);
  expect(harness.checks.length).toBe(2);
  expect(harness.checks[1].ids).toEqual(["s6", "s7"]);

  const secondCheckedAt = harness.clock.now();
  harness.checks[1].resolve({
    checked: ["s6", "s7"].map((id) => ({
      id,
      display_name: id,
      update_state: "up_to_date" as const,
      remote_revision: "rev",
      checked_at: secondCheckedAt,
    })),
    failed: [],
    cancelled: false,
  });
  await flush();
  expect(harness.clock.pending().map((timer) => timer.at)).toEqual([
    firstCheckedAt + 3 * HOUR,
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
  harness.checks[0].resolve({ checked: [], failed: [], cancelled: false });
  await flush();
});
