import { expect, test } from "nsh/test";
import { createOperationQueue } from "./queue";
import type { AppError, JobEvent, OperationJob, OperationSnapshot } from "./types";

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

test("queue tracks started, progress, result and terminal callbacks", async () => {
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
      job.onEvent({ type: "started", lane: "transfer" });
      job.onEvent({ type: "progress", progress: progress("downloading") });
      return pending.promise;
    },
  });
  await Promise.resolve();

  expect(queue.operation(id)?.state).toBe("running");
  expect(queue.operation(id)?.label?.name).toBe("Demo");
  expect(queue.operation(id)?.progress?.phase).toBe("downloading");
  expect(queue.activeOperation()?.id).toBe(id);

  pending.resolve("installed");
  await Promise.resolve();
  await Promise.resolve();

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

  const id = queue.start({
    kind: "delete",
    run: (job) => {
      job.onEvent({ type: "started", lane: "maintenance" });
      return pending.promise;
    },
  });
  await Promise.resolve();

  queue.cancel(id);
  expect(requested).toEqual([id]);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
  expect(queue.operation(id)?.state).toBe("running");

  pending.reject({ code: "CANCELLED", message: "operation was cancelled", retryable: false });
  await Promise.resolve();
  await Promise.resolve();

  expect(queue.operation(id)?.state).toBe("cancelled");
  expect(queue.operation(id)?.error?.code).toBe("CANCELLED");
  expect(terminals.map((snapshot) => snapshot.state)).toEqual(["cancelled"]);
});

test("active operation prefers transfer, then maintenance, then the oldest queued", async () => {
  const pending: { job: OperationJob; resolve: () => void }[] = [];
  const queue = createOperationQueue({ cancelJob: () => {} });
  const run = (job: OperationJob) =>
    new Promise<void>((resolve) => {
      pending.push({ job, resolve });
    });

  const transferId = queue.start({ kind: "install", run });
  const maintenanceId = queue.start({ kind: "delete", run });
  await Promise.resolve();
  expect(queue.activeOperation()?.id).toBe(transferId);

  pending[1].job.onEvent({ type: "started", lane: "maintenance" });
  expect(queue.activeOperation()?.id).toBe(maintenanceId);

  pending[0].job.onEvent({ type: "started", lane: "transfer" });
  expect(queue.activeOperation()?.id).toBe(transferId);

  pending[0].resolve();
  pending[1].resolve();
  await Promise.resolve();
  await Promise.resolve();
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
  await Promise.resolve();
  await Promise.resolve();
  expect(ran).toBe(true);
  expect(queue.operation(id)?.state).toBe("failed");
  expect(queue.operation(id)?.error?.code).toBe("CONFLICT");
});

test("queue retries a cancel requested before the native job is registered", async () => {
  let registered = false;
  const accepted: string[] = [];
  const queue = createOperationQueue({
    cancelJob: (id) => {
      if (!registered) {
        throw { code: "NOT_FOUND", message: "operation was not found", retryable: false };
      }
      accepted.push(id);
    },
  });
  let emit!: (event: JobEvent) => void;
  let finish!: () => void;
  const id = queue.start({
    kind: "import_local",
    run: (job) => {
      emit = job.onEvent;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
  });
  await Promise.resolve();

  queue.cancel(id);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
  expect(accepted.length).toBe(0);

  registered = true;
  emit({ type: "started", lane: "transfer" });
  expect(accepted).toEqual([id]);

  finish();
  await Promise.resolve();
  await Promise.resolve();
});

test("queue ignores NOT_FOUND on cancel and reports other cancel failures", () => {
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

  queue.cancel(id);
  expect(failures.length).toBe(1);
  expect(failures[0].code).toBe("INTERNAL");
  expect(queue.operation(id)?.cancel_requested).toBe(false);

  mode = "not_found";
  queue.cancel(id);
  expect(failures.length).toBe(1);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
});
