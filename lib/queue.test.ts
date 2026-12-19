import { expect, test } from "nsh/test";
import { createOperationQueue } from "./queue";
import type { AppError, OperationJob, OperationSnapshot } from "./types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function progress(phase: string) {
  return { phase, cancellable: true };
}

async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

test("queue tracks progress, result and terminal callbacks", async () => {
  const pending = deferred<string>();
  const terminals: OperationSnapshot[] = [];
  const queue = createOperationQueue({
    cancelJob: () => {},
    onTerminal: (snapshot) => terminals.push(snapshot),
  });

  const id = queue.start({
    kind: "install",
    label: { name: "Demo", source: "github" },
    run: (job) => {
      job.onEvent({ type: "progress", progress: progress("downloading") });
      return pending.promise;
    },
  });
  await flush();

  expect(queue.operation(id)?.state).toBe("running");
  expect(queue.operation(id)?.label?.name).toBe("Demo");
  expect(queue.operation(id)?.progress?.phase).toBe("downloading");
  expect(queue.activeOperation()?.id).toBe(id);

  pending.resolve("installed");
  await flush();

  expect(queue.operation(id)?.state).toBe("succeeded");
  expect(queue.operation(id)?.result).toBe("installed");
  expect(terminals.length).toBe(1);
  expect(queue.activeOperation()).toBeNull();
});

test("queue cancel requests native cancellation and settles cancelled once", async () => {
  const pending = deferred<string>();
  const requested: string[] = [];
  const terminals: OperationSnapshot[] = [];
  const queue = createOperationQueue({
    cancelJob: (id) => requested.push(id),
    onTerminal: (snapshot) => terminals.push(snapshot),
  });
  let job: OperationJob | null = null;

  const id = queue.start({
    kind: "delete",
    run: (current) => {
      job = current;
      return pending.promise;
    },
  });
  await flush();

  queue.cancel(id);
  expect(requested).toEqual([id]);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
  expect(queue.operation(id)?.state).toBe("running");
  expect(job!.isCancelRequested()).toBe(true);

  pending.reject({ code: "CANCELLED", message: "operation was cancelled", retryable: false });
  await flush();

  expect(queue.operation(id)?.state).toBe("cancelled");
  expect(queue.operation(id)?.error?.code).toBe("CANCELLED");
  expect(terminals.map((snapshot) => snapshot.state)).toEqual(["cancelled"]);
});

test("lanes run concurrently and serialize work of the same lane", async () => {
  const resolvers = new Map<string, () => void>();
  const started: string[] = [];
  const queue = createOperationQueue({ cancelJob: () => {} });
  const run = (name: string) => (job: OperationJob) => {
    started.push(name);
    return new Promise<void>((resolve) => {
      resolvers.set(job.id, resolve);
    });
  };

  const transferId = queue.start({ kind: "install", run: run("transfer-1") });
  const maintenanceId = queue.start({ kind: "delete", run: run("maintenance-1") });
  const queuedTransferId = queue.start({ kind: "import_local", run: run("transfer-2") });
  await flush();

  expect(started).toEqual(["transfer-1", "maintenance-1"]);
  expect(queue.operation(queuedTransferId)?.state).toBe("queued");
  expect(queue.activeOperation()?.id).toBe(transferId);

  resolvers.get(transferId)!();
  await flush();

  expect(started).toEqual(["transfer-1", "maintenance-1", "transfer-2"]);
  expect(queue.operation(transferId)?.state).toBe("succeeded");
  expect(queue.activeOperation()?.id).toBe(queuedTransferId);

  resolvers.get(queuedTransferId)!();
  await flush();
  expect(queue.activeOperation()?.id).toBe(maintenanceId);

  resolvers.get(maintenanceId)!();
  await flush();
  expect(queue.activeOperation()).toBeNull();
});

test("queue start defers run and settles a synchronous throw as failed", async () => {
  let ran = false;
  const queue = createOperationQueue({ cancelJob: () => {} });
  const id = queue.start({
    kind: "rename",
    run: () => {
      ran = true;
      throw { code: "CONFLICT", message: "name is taken", retryable: false };
    },
  });

  expect(ran).toBe(false);
  expect(queue.operation(id)?.state).toBe("queued");
  await flush();
  expect(ran).toBe(true);
  expect(queue.operation(id)?.state).toBe("failed");
  expect(queue.operation(id)?.error?.code).toBe("CONFLICT");
});

test("queue retries a cancel requested before the native job token is registered", async () => {
  let registered = false;
  const accepted: string[] = [];
  const closed: string[] = [];
  let releaseOpen!: () => void;
  const queue = createOperationQueue({
    cancelJob: (id) => {
      if (!registered) {
        throw { code: "NOT_FOUND", message: "operation was not found", retryable: false };
      }
      accepted.push(id);
    },
    openJob: () =>
      new Promise<void>((resolve) => {
        releaseOpen = () => {
          registered = true;
          resolve();
        };
      }),
    closeJob: (id) => {
      closed.push(id);
    },
  });
  let ran = false;
  const id = queue.start({
    kind: "import_local",
    run: () => {
      ran = true;
      return Promise.resolve();
    },
  });
  await flush();

  queue.cancel(id);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
  expect(accepted).toEqual([]);

  releaseOpen();
  await flush();
  expect(accepted).toEqual([id]);
  expect(ran).toBe(false);
  expect(queue.operation(id)?.state).toBe("cancelled");
  expect(closed).toEqual([id]);
});

test("transfer commits wait for maintenance work and block new maintenance work", async () => {
  const releases = new Map<string, () => void>();
  const order: string[] = [];
  const queue = createOperationQueue({ cancelJob: () => {} });
  const hold = (name: string) => (job: OperationJob) => {
    order.push(name);
    return new Promise<void>((resolve) => {
      releases.set(job.id, resolve);
    });
  };

  const deleteId = queue.start({ kind: "delete", run: hold("delete") });
  await flush();
  expect(order).toEqual(["delete"]);

  const installId = queue.start({
    kind: "install",
    run: async (job) => {
      order.push("download");
      await job.runInMaintenance(() => {
        order.push("commit");
        return Promise.resolve();
      });
      order.push("install-done");
    },
  });
  await flush();
  expect(order).toEqual(["delete", "download"]);

  const renameId = queue.start({ kind: "rename", run: hold("rename") });
  await flush();
  expect(queue.operation(renameId)?.state).toBe("queued");

  releases.get(deleteId)!();
  await flush(10);
  expect(order).toEqual(["delete", "download", "commit", "install-done", "rename"]);
  expect(queue.operation(deleteId)?.state).toBe("succeeded");
  expect(queue.operation(installId)?.state).toBe("succeeded");

  releases.get(renameId)!();
  await flush();
  expect(queue.operation(renameId)?.state).toBe("succeeded");
});

test("a transfer operation cancelled while waiting for maintenance never commits", async () => {
  let releaseDelete!: () => void;
  const queue = createOperationQueue({ cancelJob: () => {} });
  const deleteId = queue.start({
    kind: "delete",
    run: () =>
      new Promise<void>((resolve) => {
        releaseDelete = resolve;
      }),
  });
  await flush();

  let committed = false;
  const installId = queue.start({
    kind: "install",
    run: async (job) => {
      await job.runInMaintenance(() => {
        committed = true;
        return Promise.resolve();
      });
    },
  });
  await flush();

  queue.cancel(installId);
  releaseDelete();
  await flush(10);

  expect(committed).toBe(false);
  expect(queue.operation(deleteId)?.state).toBe("succeeded");
  expect(queue.operation(installId)?.state).toBe("cancelled");
});

test("direct maintenance work waits for a running maintenance operation", async () => {
  let releaseDelete!: () => void;
  const order: string[] = [];
  const queue = createOperationQueue({ cancelJob: () => {} });
  const deleteId = queue.start({
    kind: "delete",
    run: () => {
      order.push("delete-start");
      return new Promise<void>((resolve) => {
        releaseDelete = () => {
          order.push("delete-done");
          resolve();
        };
      });
    },
  });
  await flush();

  const writer = queue.runMaintenance(async () => {
    order.push("agent-write");
  });
  await flush();
  expect(order).toEqual(["delete-start"]);

  releaseDelete();
  await writer;
  await flush();
  expect(order).toEqual(["delete-start", "delete-done", "agent-write"]);
  expect(queue.operation(deleteId)?.state).toBe("succeeded");
});

test("queue ignores NOT_FOUND on cancel and reports other cancel failures", async () => {
  let mode: "not_found" | "internal" = "internal";
  const failures: AppError[] = [];
  const queue = createOperationQueue({
    cancelJob: () => {
      if (mode === "not_found") {
        throw { code: "NOT_FOUND", message: "operation was not found", retryable: false };
      }
      throw { code: "INTERNAL", message: "worker stopped", retryable: false };
    },
    onCancelFailed: (error) => failures.push(error),
  });

  const id = queue.start({
    kind: "rename",
    run: () => new Promise<void>(() => {}),
  });
  await flush();

  queue.cancel(id);
  expect(failures.length).toBe(1);
  expect(failures[0].code).toBe("INTERNAL");
  expect(queue.operation(id)?.cancel_requested).toBe(false);

  mode = "not_found";
  queue.cancel(id);
  expect(failures.length).toBe(1);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
});

test("queued cancellation never runs or opens a native job", async () => {
  const requested: string[] = [];
  const opened: string[] = [];
  const ran: string[] = [];
  const queue = createOperationQueue({
    cancelJob: (id) => requested.push(id),
    openJob: (id) => {
      opened.push(id);
    },
    closeJob: () => {},
  });
  let finishFirst!: () => void;
  const firstId = queue.start({
    kind: "install",
    run: (job) => {
      ran.push(job.id);
      return new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    },
  });
  const secondId = queue.start({
    kind: "import_local",
    run: (job) => {
      ran.push(job.id);
      return Promise.resolve();
    },
  });
  await flush();

  queue.cancel(secondId);
  expect(queue.operation(secondId)?.state).toBe("cancelled");
  expect(requested).toEqual([]);
  expect(opened).toEqual([firstId]);

  finishFirst();
  await flush();
  expect(ran).toEqual([firstId]);
  expect(opened).toEqual([firstId]);
});

test("cancelling while the native token opens settles without running", async () => {
  let releaseOpen!: () => void;
  const closed: string[] = [];
  const accepted: string[] = [];
  const queue = createOperationQueue({
    cancelJob: (id) => accepted.push(id),
    openJob: () =>
      new Promise<void>((resolve) => {
        releaseOpen = resolve;
      }),
    closeJob: (id) => {
      closed.push(id);
    },
  });
  let ran = false;
  const id = queue.start({
    kind: "install",
    run: () => {
      ran = true;
      return Promise.resolve();
    },
  });
  await flush();
  expect(queue.operation(id)?.state).toBe("running");

  queue.cancel(id);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
  expect(accepted).toEqual([id]);

  releaseOpen();
  await flush();
  expect(ran).toBe(false);
  expect(queue.operation(id)?.state).toBe("cancelled");
  expect(closed).toEqual([id]);
});
