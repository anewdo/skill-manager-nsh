import { expect, test } from "nsh/test";
import { createKeyedLockManager, GLOBAL_LOCK_KEY } from "./write-locks";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

test("keyed locks grant disjoint exclusive keys concurrently and release idempotently", async () => {
  const manager = createKeyedLockManager();
  const first = await manager.acquire({ exclusive: ["a"] });
  const second = await manager.acquire({ exclusive: ["b"] });
  first();
  first();
  const again = await manager.acquire({ exclusive: ["a"] });
  again();
  second();
});

test("keyed locks serialize the same exclusive key in FIFO order", async () => {
  const manager = createKeyedLockManager();
  const order: number[] = [];
  const first = await manager.acquire({ exclusive: ["entry"] });
  let secondGranted = false;
  const second = manager.acquire({ exclusive: ["entry"] }).then((release) => {
    secondGranted = true;
    order.push(2);
    release();
  });
  const third = manager.acquire({ exclusive: ["entry"] }).then((release) => {
    order.push(3);
    release();
  });
  await flush();
  expect(secondGranted).toBe(false);
  first();
  await Promise.all([second, third]);
  expect(order).toEqual([2, 3]);
});

test("shared keys overlap with readers and exclude writers with writer priority", async () => {
  const manager = createKeyedLockManager();
  const order: string[] = [];
  const releaseReader1 = await manager.acquire({ shared: ["source"] });
  const writerPromise = manager.acquire({ exclusive: ["source"] }).then((release) => {
    order.push("writer");
    return release;
  });
  await flush();
  // A reader queued after a conflicting writer must not starve the writer.
  let reader2Started = false;
  const reader2Promise = manager
    .acquire({ shared: ["source"] })
    .then((release) => {
      reader2Started = true;
      order.push("reader2");
      return release;
    });
  await flush();
  expect(reader2Started).toBe(false);

  releaseReader1();
  const releaseWriter = await writerPromise;
  expect(order).toEqual(["writer"]);
  expect(reader2Started).toBe(false);

  releaseWriter();
  const releaseReader2 = await reader2Promise;
  releaseReader2();
  expect(order).toEqual(["writer", "reader2"]);
});

test("multi-key acquisition waits for every key and lets disjoint keys proceed", async () => {
  const manager = createKeyedLockManager();
  const releaseAB = await manager.acquire({ exclusive: ["a", "b"] });
  let bcGranted = false;
  const bcPromise = manager
    .acquire({ exclusive: ["b", "c"] })
    .then((release) => {
      bcGranted = true;
      return release;
    });
  await flush();
  expect(bcGranted).toBe(false);
  // Disjoint keys bypass a queued multi-key request rather than queueing behind it.
  const releaseD = await manager.acquire({ exclusive: ["d"] });
  releaseD();
  await flush();
  expect(bcGranted).toBe(false);

  releaseAB();
  const releaseBC = await bcPromise;
  expect(bcGranted).toBe(true);
  releaseBC();
});

test("global exclusive lock waits for all holders and blocks newcomers", async () => {
  const manager = createKeyedLockManager();
  const releaseShared = await manager.acquire({ shared: ["target"] });
  let globalGranted = false;
  const globalPromise = manager.acquire({ exclusive: [GLOBAL_LOCK_KEY] }).then((release) => {
    globalGranted = true;
    return release;
  });
  await flush();
  expect(globalGranted).toBe(false);

  let newcomerGranted = false;
  const newcomerPromise = manager.acquire({ exclusive: ["unrelated"] }).then((release) => {
    newcomerGranted = true;
    return release;
  });
  await flush();
  expect(newcomerGranted).toBe(false);

  releaseShared();
  const releaseGlobal = await globalPromise;
  expect(newcomerGranted).toBe(false);
  releaseGlobal();
  const releaseNewcomer = await newcomerPromise;
  releaseNewcomer();
});

test("reversed overlapping key orders never deadlock", async () => {
  const manager = createKeyedLockManager();
  const gate = deferred();
  const order: string[] = [];
  const first = manager
    .acquire({ exclusive: ["x"], shared: ["s"] })
    .then(async (release) => {
      order.push("first");
      await gate.promise;
      release();
    });
  const second = manager
    .acquire({ exclusive: ["x"], shared: ["s"] })
    .then((release) => {
      order.push("second");
      release();
    });
  await flush();
  gate.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(["first", "second"]);
});
