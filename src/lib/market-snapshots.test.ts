import { expect, test } from "nsh/test";
import { SourcesNative } from "skills-manager-nsh-native";
import { createMarketSnapshotCache } from "./market-snapshots";
import type { OperationTaskContext, RepositorySnapshot, SkillSource } from "./types";

function source(repository: string, skill = "demo"): SkillSource {
  return { sourceType: "github", sourceKey: `github:${repository}/${skill}`, repository,
    url: `https://github.com/${repository}.git`, marketplaceSkillId: skill };
}

function context(signal?: AbortSignal): OperationTaskContext {
  return { id: "isolated-market-snapshot", signal, onEvent() {}, isCancelRequested: () => signal?.aborted ?? false };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(run: (state: {
  cache: ReturnType<typeof createMarketSnapshotCache>;
  requests: { repository: string | null | undefined; reference: string | null; revision: string | null }[];
  disposed: string[];
  advance(ms: number): void;
  latest(revision: string): void;
}) => Promise<void>) {
  const original = { fetch: SourcesNative.fetchSnapshot, now: Date.now };
  const requests: { repository: string | null | undefined; reference: string | null; revision: string | null }[] = [];
  const disposed: string[] = [];
  let now = 1000;
  let latest = "commit-1";
  Date.now = () => now;
  SourcesNative.fetchSnapshot = async (item, reference, revision) => {
    requests.push({ repository: item.repository, reference, revision });
    const resolved = revision ?? latest;
    return { reference: reference ?? "refs/heads/main", revision: resolved,
      dispose: () => { disposed.push(`${item.repository}:${resolved}`); } } as RepositorySnapshot;
  };
  try {
    await run({ cache: createMarketSnapshotCache(), requests, disposed,
      advance: (ms) => { now += ms; }, latest: (revision) => { latest = revision; } });
  } finally {
    SourcesNative.fetchSnapshot = original.fetch;
    Date.now = original.now;
  }
}

test("market Skills share one repository snapshot and serialize Git work with cancellable waiters", async () => {
  await fixture(async ({ cache, requests }) => {
    const first = cache.retain(source("shared/repo", "one"));
    const waiting = cache.retain(source("shared/repo", "two"));
    const third = cache.retain(source("shared/repo", "three"));
    const entered = deferred();
    const finish = deferred();
    const firstRun = first.run(context(), async () => { entered.resolve(); await finish.promise; });
    await entered.promise;
    const abort = new AbortController();
    let waitingEntered = false;
    const cancelled = waiting.run(context(abort.signal), async () => { waitingEntered = true; });
    abort.abort();
    let failure: unknown;
    try { await cancelled; } catch (error) { failure = error; }
    expect((failure as { code: string }).code).toBe("CANCELLED");
    waiting.release();
    const thirdRun = third.run(context(), async (snapshot) => snapshot.revision);
    finish.resolve();
    await firstRun;
    expect(await thirdRun).toBe("commit-1");
    expect(waitingEntered).toBe(false);
    expect(requests.length).toBe(1);
    first.release();
    third.release();
  });
});

test("LRU and idle eviction preserve a queued install until its final reference releases", async () => {
  await fixture(async ({ cache, requests, disposed, advance }) => {
    const original = cache.retain(source("queued/repo"));
    await original.run(context(), async () => {});
    original.release();
    const queued = cache.retain(source("queued/repo"), { revision: "commit-1", reference: "refs/heads/main" });
    for (const repository of ["other/one", "other/two", "other/three"]) {
      advance(1);
      const lease = cache.retain(source(repository));
      await lease.run(context(), async () => {});
      lease.release();
    }
    expect(disposed.includes("queued/repo:commit-1")).toBe(false);
    advance(5 * 60 * 1000);
    const sweep = cache.retain(source("other/four"));
    sweep.release();
    expect(await queued.run(context(), async (snapshot) => snapshot.revision)).toBe("commit-1");
    expect(requests.length).toBe(4);
    queued.release();
    queued.release();
    expect(disposed.filter((item) => item === "queued/repo:commit-1").length).toBe(1);
  });
});

test("evicted previews refetch their reference and commit without replacing the current snapshot", async () => {
  await fixture(async ({ cache, requests, disposed, latest }) => {
    latest("commit-2");
    const current = cache.retain(source("version/repo"));
    await current.run(context(), async () => {});
    current.release();
    const old = cache.retain(source("version/repo"), { revision: "commit-1", reference: "refs/heads/old-default" });
    expect(await old.run(context(), async (snapshot) => snapshot.revision)).toBe("commit-1");
    old.release();
    expect(disposed).toEqual(["version/repo:commit-1"]);
    const next = cache.retain(source("version/repo", "another"));
    expect(await next.run(context(), async (snapshot) => snapshot.revision)).toBe("commit-2");
    next.release();
    expect(requests).toEqual([
      { repository: "version/repo", reference: null, revision: null },
      { repository: "version/repo", reference: "refs/heads/old-default", revision: "commit-1" },
    ]);
    const changedRef = cache.retain(source("version/repo"), { revision: "commit-2", reference: "refs/heads/other" });
    expect(await changedRef.run(context(), async (snapshot) => snapshot.reference)).toBe("refs/heads/other");
    changedRef.release();
    expect(requests.length).toBe(3);
  });
});

test("failed snapshot creation permits a fresh task to rebuild", async () => {
  await fixture(async ({ cache, requests }) => {
    const fetch = SourcesNative.fetchSnapshot;
    const failure = { code: "NETWORK", message: "offline", retryable: true };
    SourcesNative.fetchSnapshot = async () => { throw failure; };
    const first = cache.retain(source("retry/repo"));
    let rejected: unknown;
    try { await first.run(context(), async () => {}); } catch (error) { rejected = error; }
    first.release();
    expect(rejected).toBe(failure);
    SourcesNative.fetchSnapshot = fetch;
    const next = cache.retain(source("retry/repo"));
    expect(await next.run(context(), async (snapshot) => snapshot.revision)).toBe("commit-1");
    next.release();
    expect(requests.length).toBe(1);
  });
});

test("switching a cancelled preview preserves the next preview snapshot for installation", async () => {
  await fixture(async ({ cache, requests, disposed }) => {
    const fetch = SourcesNative.fetchSnapshot;
    const started = deferred();
    const finish = deferred();
    let attempts = 0;
    SourcesNative.fetchSnapshot = async (...args) => {
      attempts += 1;
      if (attempts === 1) {
        started.resolve();
        await finish.promise;
        throw { code: "CANCELLED", message: "preview was cancelled", retryable: false };
      }
      return fetch(...args);
    };
    const abort = new AbortController();
    const first = cache.retain(source("switch/repo", "one"));
    const firstRun = first.run(context(abort.signal), async () => {}).catch((error) => error)
      .finally(() => first.release());
    await started.promise;
    const second = cache.retain(source("switch/repo", "two"));
    const secondRun = second.run(context(), async (snapshot) => snapshot.revision);
    abort.abort();
    finish.resolve();
    expect((await firstRun).code).toBe("CANCELLED");
    expect(await secondRun).toBe("commit-1");
    second.release();
    expect(disposed).toEqual([]);
    const install = cache.retain(source("switch/repo", "two"), { reference: "refs/heads/main", revision: "commit-1" });
    expect(await install.run(context(), async (snapshot) => snapshot.revision)).toBe("commit-1");
    install.release();
    expect(attempts).toBe(2);
    expect(requests.length).toBe(1);
    expect(disposed).toEqual([]);
  });
});

test("idle timer actively frees an unreferenced repository snapshot", async () => {
  const original = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  let expire!: () => void;
  globalThis.setTimeout = ((callback: () => void) => { expire = callback; return 1; }) as typeof setTimeout;
  globalThis.clearTimeout = () => {};
  try {
    await fixture(async ({ cache, disposed }) => {
      const lease = cache.retain(source("idle/repo"));
      await lease.run(context(), async () => {});
      lease.release();
      expect(disposed).toEqual([]);
      expire();
      expect(disposed).toEqual(["idle/repo:commit-1"]);
    });
  } finally {
    globalThis.setTimeout = original.set;
    globalThis.clearTimeout = original.clear;
  }
});
