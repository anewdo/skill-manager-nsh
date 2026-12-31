import { expect, test } from "nsh/test";
import { createOperationQueue } from "../lib/queue";
import type { OperationContext } from "../lib/types";
import { createDownloads, type Downloads } from "./downloads";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setup() {
  let downloads!: Downloads;
  const queue = createOperationQueue({ cancelTask: () => {},
    onProgress: (snapshot) => downloads.sample(snapshot),
    onTerminal: (snapshot) => downloads.forget(snapshot.id),
  });
  downloads = createDownloads(queue.operations, queue.dismissFailed);
  return { queue, downloads };
}

test("closing and clearing failures release their records while active tasks stay visible", async () => {
  const { queue, downloads } = setup();
  const installGate = deferred();
  const localGate = deferred();
  const started = deferred();
  const localDone = deferred();
  const urlDone = deferred();
  const install = queue.start({ kind: "install", run: () => installGate.promise });
  const local = queue.start({ kind: "import_local", run: () => { started.resolve(); return localGate.promise; },
    onTerminal: () => localDone.resolve() });
  const url = queue.start({ kind: "import_url", run: async () => {}, onTerminal: () => urlDone.resolve() });
  await started.promise;
  expect(downloads.queue().map((item) => item.id)).toEqual([install, local, url]);
  localGate.reject({ code: "IO", message: "locked", retryable: false });
  await localDone.promise;
  expect(downloads.queue().map((item) => item.id)).toEqual([install, url, local]);
  downloads.dismiss(local);
  expect(queue.operation(local)).toBeNull();
  const failedDone = deferred();
  const failed = queue.start({ kind: "import_local", run: async () => { throw new Error("failed"); },
    onTerminal: () => failedDone.resolve() });
  await failedDone.promise;
  downloads.clearFailed();
  expect(queue.operation(failed)).toBeNull();
  expect(downloads.queue().map((item) => item.id)).toEqual([install, url]);
  installGate.resolve();
  await urlDone.promise;
  expect(queue.operations()).toEqual({});
});

test("terminal handling drops transfer samples and displayed speed before failed dismissal", async () => {
  const originalNow = Date.now;
  const originalInterval = globalThis.setInterval;
  let now = 0;
  let tick!: () => void;
  Date.now = () => now;
  globalThis.setInterval = (handler) => { tick = handler; return 1; };
  const { queue, downloads } = setup();
  const gate = deferred();
  const started = deferred();
  const done = deferred();
  let context!: OperationContext;
  try {
    downloads.start();
    const id = queue.start({ kind: "install", run: (task) => {
      context = task; started.resolve(); return gate.promise;
    }, onTerminal: () => done.resolve() });
    await started.promise;
    context.onEvent({ type: "progress", progress: { phase: "downloading", bytes: 0, cancellable: true } });
    now = 500;
    context.onEvent({ type: "progress", progress: { phase: "downloading", bytes: 1000, cancellable: true } });
    tick();
    expect(downloads.speeds()[id]).toBe(2000);
    gate.reject({ code: "NETWORK", message: "offline", retryable: true });
    await done.promise;
    expect(downloads.speeds()).toEqual({});
    tick();
    expect(downloads.speeds()).toEqual({});
    downloads.dismiss(id);
    expect(queue.operations()).toEqual({});
  } finally {
    Date.now = originalNow;
    globalThis.setInterval = originalInterval;
  }
});

test("Git samples spaced over a second retain a speed until a new transfer stage", () => {
  const originalNow = Date.now;
  const originalInterval = globalThis.setInterval;
  let now = 0;
  let tick!: () => void;
  Date.now = () => now;
  globalThis.setInterval = (handler) => { tick = handler; return 1; };
  const { downloads } = setup();
  const snapshot = { id: "git", kind: "install", state: "running", cancel_requested: false,
    result: null, error: null, created_at: 0, updated_at: 0 } as const;
  const sample = (bytes?: number) => downloads.sample({ ...snapshot,
    progress: { phase: "downloading", bytes, cancellable: true } });
  try {
    downloads.start();
    sample(0);
    now = 1200;
    sample(2400);
    now = 1500;
    tick();
    expect(downloads.speeds().git).toBe(2000);
    now = 2400;
    sample(4800);
    now = 2900;
    tick();
    expect(downloads.speeds().git).toBe(2000);
    now = 5500;
    tick();
    expect(downloads.speeds()).toEqual({});
    now = 6000;
    sample(0);
    now = 7000;
    sample(1000);
    tick();
    expect(downloads.speeds().git).toBe(1000);
    sample();
    expect(downloads.speeds()).toEqual({});
  } finally {
    Date.now = originalNow;
    globalThis.setInterval = originalInterval;
  }
});
