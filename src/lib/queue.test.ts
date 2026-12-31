import { expect, test } from "nsh/test";
import { createOperationQueue, pendingOperations, updatingSkillIds } from "./queue";
import { agentKeysForTargets, busyDeploymentAgents } from "./deploy";
import { deploymentLocks, LIBRARY_WRITE_KEY, skillSourceLockKey, targetRootLockKey } from "./write-locks";
import type { AgentSummary, AppError, DeploymentAgent, OperationSnapshot, OperationContext, OperationTaskContext } from "./types";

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

test("deployment tasks protect every directory member from queueing through their terminal state", async () => {
  const base: AgentSummary = {
    key: "a", display_name: "A", is_custom: true, detected: true, visible: true,
    main_path: "/shared", skills_path: "/shared/skills", path_exists: true,
    project_skills_relative: ".shared/skills",
  };
  const agents = [
    base,
    { ...base, key: "b", visible: false },
    { ...base, key: "c", skills_path: "/other/skills", project_skills_relative: ".other/skills" },
  ];
  const members = agentKeysForTargets(agents, [{ rootPath: "/shared/skills/", projectRoot: null }]);
  expect(members).toEqual(["a", "b"]);
  expect(agentKeysForTargets(agents, [{ rootPath: "/project/.shared/skills", projectRoot: "/project" }]))
    .toEqual(["a", "b"]);

  for (const state of ["succeeded", "failed", "cancelled"] as const) {
    const queue = createOperationQueue({ cancelTask: () => {} });
    const busyAgents = () => [...busyDeploymentAgents(
      pendingOperations(Object.values(queue.operations())), {}, new Set(),
    )];
    const gate = deferred<void>();
    const started = deferred<void>();
    const terminal = deferred<OperationSnapshot>();
    const firstId = queue.start({
      kind: "deploy", deploymentAgentKeys: members,
      locks: deploymentLocks("/shared/skills", "one"),
      run: () => { started.resolve(); return gate.promise; },
      onTerminal: terminal.resolve,
    });
    expect(busyAgents()).toEqual(["a", "b"]);
    await started.promise;
    const secondId = queue.start({
      kind: "undeploy", deploymentAgentKeys: members,
      locks: deploymentLocks("/shared/skills", "one"), run: async () => {},
    });
    expect(queue.operation(firstId)?.state).toBe("running");
    expect(queue.operation(secondId)?.state).toBe("queued");
    queue.cancel(secondId);
    expect(busyAgents()).toEqual(["a", "b"]);
    if (state === "succeeded") {
      gate.resolve();
    } else {
      if (state === "cancelled") {
        queue.cancel(firstId);
        expect(busyAgents()).toEqual(["a", "b"]);
      }
      gate.reject({ code: state === "cancelled" ? "CANCELLED" : "IO", message: state, retryable: false });
    }
    expect((await terminal.promise).state).toBe(state);
    expect(busyAgents()).toEqual([]);
  }
});

async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

test("updates track Skills from queueing through each terminal state and derive current deployed Agents", async () => {
  for (const state of ["succeeded", "failed", "cancelled"] as const) {
    const queue = createOperationQueue({ cancelTask: () => {} });
    const gate = deferred<void>();
    const done = deferred<OperationSnapshot>();
    const localGate = deferred<void>();
    const localDone = deferred<OperationSnapshot>();
    const active = () => pendingOperations(Object.values(queue.operations()));
    const update = queue.start({ kind: "apply_update", updatingSkillIds: ["one"],
      run: () => gate.promise, onTerminal: done.resolve });
    const local = queue.start({ kind: "import_local", updatingSkillIds: ["two", "three"],
      run: () => localGate.promise, onTerminal: localDone.resolve });
    expect([...updatingSkillIds(active())]).toEqual(["one", "two", "three"]);
    const deployments: Record<string, DeploymentAgent[]> = {};
    expect([...busyDeploymentAgents(active(), deployments, updatingSkillIds(active()))]).toEqual([]);
    deployments.one = [{ key: "visible", display_name: "Visible" }, { key: "hidden", display_name: "Hidden" }];
    deployments.two = [{ key: "visible", display_name: "Visible" }];
    expect([...busyDeploymentAgents(active(), deployments, updatingSkillIds(active()))]).toEqual(["visible", "hidden"]);
    await flush();
    expect([...updatingSkillIds(active())]).toEqual(["one", "two", "three"]);
    if (state === "succeeded") gate.resolve();
    else {
      if (state === "cancelled") queue.cancel(update);
      gate.reject({ code: state === "cancelled" ? "CANCELLED" : "IO", message: state, retryable: false });
    }
    expect((await done.promise).state).toBe(state);
    await flush();
    expect([...updatingSkillIds(active())]).toEqual(["two", "three"]);
    expect([...busyDeploymentAgents(active(), deployments, updatingSkillIds(active()))]).toEqual(["visible"]);
    queue.cancel(local);
    localGate.reject({ code: "CANCELLED", message: "cancelled", retryable: false });
    expect((await localDone.promise).state).toBe("cancelled");
    expect([...updatingSkillIds(active())]).toEqual([]);
    expect([...busyDeploymentAgents(active(), deployments, updatingSkillIds(active()))]).toEqual([]);
  }
});

test("a deployment queued before an update finishes before the update commits", async () => {
  const queue = createOperationQueue({ cancelTask: () => {} });
  const deploying = deferred<void>();
  const deployed = deferred<void>();
  const updated = deferred<OperationSnapshot>();
  const writes: string[] = [];
  queue.start({ kind: "deploy", deploymentAgentKeys: ["agent"],
    locks: deploymentLocks("/agent/skills", "one"),
    run: async () => { deploying.resolve(); await deployed.promise; writes.push("deploy"); },
  });
  await deploying.promise;
  const update = queue.start({ kind: "apply_update", updatingSkillIds: ["one"],
    run: (task) => task.runWithWriteLock(async () => { writes.push("update"); },
      { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] }), onTerminal: updated.resolve,
  });
  await flush();
  expect(writes).toEqual([]);
  expect(queue.operation(update)?.state).toBe("running");
  deployed.resolve();
  expect((await updated.promise).state).toBe("succeeded");
  expect(writes).toEqual(["deploy", "update"]);
});

test("dangling cleanup waits for library writes and excludes deployment into its directory", async () => {
  const queue = createOperationQueue({ cancelTask: () => {} });
  const libraryGate = deferred<void>();
  const libraryStarted = deferred<void>();
  const library = queue.runWithWriteLock(() => {
    libraryStarted.resolve();
    return libraryGate.promise;
  }, { exclusive: [LIBRARY_WRITE_KEY] });
  await libraryStarted.promise;
  const cleanupGate = deferred<string | null>();
  const cleanupStarted = deferred<void>();
  const cleanupDone = deferred<OperationSnapshot>();
  const id = queue.start({
    kind: "clear_dangling_link", label: { name: "broken", source: "Agent" },
    locks: { exclusive: [LIBRARY_WRITE_KEY, targetRootLockKey("/agent/skills")] },
    run: () => { cleanupStarted.resolve(); return cleanupGate.promise; },
    onTerminal: cleanupDone.resolve,
  });
  await flush();
  expect(queue.operation(id)?.state).toBe("queued");
  libraryGate.resolve();
  await library;
  await cleanupStarted.promise;
  const deployment = queue.start({
    kind: "deploy", locks: deploymentLocks("/agent/skills", "one"), run: async () => {},
  });
  await flush();
  expect(queue.operation(deployment)?.state).toBe("queued");
  cleanupGate.resolve(null);
  expect((await cleanupDone.promise).state).toBe("succeeded");
  await flush();
  expect(queue.operation(deployment)).toBeNull();
});

test("queue tracks progress, result and terminal callbacks", async () => {
  const pending = deferred<string>();
  const terminals: OperationSnapshot[] = [];
  const queue = createOperationQueue({
    cancelTask: () => {},
    onTerminal: (snapshot) => terminals.push(snapshot),
  });

  const id = queue.start({
    kind: "install",
    label: { name: "Demo", source: "github" },
    run: (context) => {
      context.onEvent({ type: "progress", progress: progress("downloading") });
      return pending.promise;
    },
  });
  await flush();

  expect(queue.operation(id)?.state).toBe("running");
  expect(queue.operation(id)?.label?.name).toBe("Demo");
  expect(queue.operation(id)?.progress?.phase).toBe("downloading");

  pending.resolve("installed");
  await flush();

  expect(queue.operation(id)).toBeNull();
  expect(terminals[0].result).toBe("installed");
  expect(terminals.length).toBe(1);
});

test("released tasks forward late change events while ignoring progress", async () => {
  let forward!: OperationContext["onEvent"];
  const changed: string[] = [];
  const done = deferred<void>();
  const queue = createOperationQueue({
    cancelTask: () => {},
    onLibraryChanged: () => changed.push("library"),
    onDeploymentChanged: () => changed.push("deployment"),
    onProgress: () => changed.push("progress"),
  });
  queue.start({ kind: "install", run: async (context) => { forward = context.onEvent; return "done"; },
    onTerminal: (snapshot) => {
      expect(queue.operation(snapshot.id)?.result).toBe("done");
      done.resolve();
    },
  });
  await done.promise;
  expect(queue.operations()).toEqual({});
  forward({ type: "library-changed" });
  forward({ type: "deployment-changed" });
  forward({ type: "progress", progress: progress("downloading") });
  expect(changed).toEqual(["library", "deployment"]);
  expect(queue.operations()).toEqual({});
});

test("network operations are FIFO while local import and deletion run during a download", async () => {
  const queue = createOperationQueue({ cancelTask: () => {} });
  const started: string[] = [];
  const gates = Array.from({ length: 4 }, () => deferred<void>());
  const kinds = ["install", "import_url", "check_updates", "apply_update"] as const;
  const ids = kinds.map((kind, index) => queue.start({
    kind,
    run: () => { started.push(kind); return gates[index].promise; },
  }));
  const local = queue.start({ kind: "import_local", run: (task) => task.runWithWriteLock(async () => {
    started.push("import_local");
  }, { exclusive: [LIBRARY_WRITE_KEY] }) });
  const deletion = queue.start({ kind: "delete",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
    run: async () => { started.push("delete"); },
  });
  await flush(20);
  expect(started).toEqual(["install", "delete", "import_local"]);
  expect(queue.operation(local)).toBeNull();
  expect(queue.operation(deletion)).toBeNull();
  expect(ids.slice(1).map((id) => queue.operation(id)?.state)).toEqual(["queued", "queued", "queued"]);
  for (let index = 0; index < gates.length; index += 1) {
    gates[index].resolve();
    await flush(20);
    expect(queue.operation(ids[index])).toBeNull();
    expect(started.filter((kind) => kinds.includes(kind as typeof kinds[number])))
      .toEqual(kinds.slice(0, Math.min(index + 2, kinds.length)));
  }
});

test("cancelling a deletion waiting for a deployed Skill releases unrelated library commits", async () => {
  const queue = createOperationQueue({ cancelTask: () => {} });
  const deploymentGate = deferred<void>();
  const deployment = queue.start({ kind: "deploy", locks: deploymentLocks("/agent/skills", "one"),
    run: () => deploymentGate.promise });
  const deletion = queue.start({ kind: "delete",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
    run: async () => { throw new Error("cancelled deletion must not run"); },
  });
  const install = queue.start({ kind: "install", run: (task) => task.runWithWriteLock(
    async () => "installed", { exclusive: [LIBRARY_WRITE_KEY] },
  ) });
  await flush(20);
  expect(queue.operation(deletion)?.state).toBe("queued");
  expect(queue.operation(install)?.state).toBe("running");
  queue.cancel(deletion);
  await flush(20);
  expect(queue.operation(deletion)).toBeNull();
  expect(queue.operation(install)).toBeNull();
  expect(queue.operation(deployment)?.state).toBe("running");
  deploymentGate.resolve();
  await flush(20);
});

test("queue calls each operation's terminal handler once", async () => {
  const calls: string[] = [];
  const queue = createOperationQueue({ cancelTask: () => {} });

  const id = queue.start({
    kind: "rename",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
    run: () => Promise.resolve("done"),
    onTerminal: (snapshot) => calls.push(`${snapshot.id}:${snapshot.state}`),
  });
  await flush();

  expect(calls).toEqual([`${id}:succeeded`]);
});

test("terminal callbacks distinguish successful null cleanup results from backup warning paths", async () => {
  const queue = createOperationQueue({ cancelTask: () => {} });
  const results: string[] = [];
  for (const path of [null, "/agent/skills/.backup"] as const) {
    const done = deferred<void>();
    queue.start({ kind: "clear_dangling_link",
      locks: { exclusive: [LIBRARY_WRITE_KEY, targetRootLockKey("/agent/skills")] },
      run: async () => path,
      onTerminal: (snapshot) => {
        if (snapshot.state === "succeeded") {
          const warningPath: string | null = snapshot.result;
          results.push(warningPath ?? "cleared");
        }
        done.resolve();
      },
    });
    await done.promise;
  }
  expect(results).toEqual(["cleared", "/agent/skills/.backup"]);
});

test("queue cancel requests native cancellation and settles cancelled once", async () => {
  const pending = deferred<string>();
  const requested: string[] = [];
  const terminals: OperationSnapshot[] = [];
  const queue = createOperationQueue({
    cancelTask: (id) => requested.push(id),
    onTerminal: (snapshot) => terminals.push(snapshot),
  });
  let context: OperationTaskContext | null = null;

  const id = queue.start({
    kind: "delete",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
    run: (current) => {
      context = current;
      return pending.promise;
    },
  });
  await flush();

  queue.cancel(id);
  expect(requested).toEqual([id]);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
  expect(queue.operation(id)?.state).toBe("running");
  expect(context!.isCancelRequested()).toBe(true);

  pending.reject({ code: "CANCELLED", message: "operation was cancelled", retryable: false });
  await flush();

  expect(queue.operation(id)).toBeNull();
  expect(terminals[0].error?.code).toBe("CANCELLED");
  expect(terminals.map((snapshot) => snapshot.state)).toEqual(["cancelled"]);
});

test("queue start defers run and settles a synchronous throw as failed", async () => {
  let ran = false;
  const queue = createOperationQueue({ cancelTask: () => {} });
  const id = queue.start({
    kind: "rename",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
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

test("queue retries a cancel requested before the native task is registered", async () => {
  let registered = false;
  const accepted: string[] = [];
  const unregistered: string[] = [];
  let releaseRegister!: () => void;
  const queue = createOperationQueue({
    cancelTask: (id) => {
      if (!registered) {
        throw { code: "NOT_FOUND", message: "operation was not found", retryable: false };
      }
      accepted.push(id);
    },
    registerTask: () =>
      new Promise<void>((resolve) => {
        releaseRegister = () => {
          registered = true;
          resolve();
        };
      }),
    unregisterTask: (id) => {
      unregistered.push(id);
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

  releaseRegister();
  await flush();
  expect(accepted).toEqual([id]);
  expect(ran).toBe(false);
  expect(queue.operation(id)).toBeNull();
  expect(unregistered).toEqual([id]);
});

test("a network task cancelled while waiting for the write lock releases the queue without committing", async () => {
  let releaseDelete!: () => void;
  const queue = createOperationQueue({ cancelTask: () => {} });
  const deleteId = queue.start({
    kind: "delete",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
    run: () =>
      new Promise<void>((resolve) => {
        releaseDelete = resolve;
      }),
  });
  await flush();

  let committed = false;
  const installId = queue.start({
    kind: "install",
    run: async (context) => {
      await context.runWithWriteLock(() => {
        committed = true;
        return Promise.resolve();
      });
    },
  });
  await flush();

  queue.cancel(installId);
  await flush(20);
  expect(queue.operation(installId)).toBeNull();
  const next = queue.start({ kind: "check_updates", run: async () => "checked" });
  await flush(20);
  expect(queue.operation(next)).toBeNull();
  expect(queue.operation(deleteId)?.state).toBe("running");
  releaseDelete();
  await flush(10);

  expect(committed).toBe(false);
  expect(queue.operation(deleteId)).toBeNull();
  expect(queue.operation(installId)).toBeNull();
});

test("direct library writes wait for a running deletion", async () => {
  let releaseDelete!: () => void;
  const order: string[] = [];
  const queue = createOperationQueue({ cancelTask: () => {} });
  const deleteId = queue.start({
    kind: "delete",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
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

  const writer = queue.runWithWriteLock(async () => {
    order.push("agent-write");
  });
  await flush();
  expect(order).toEqual(["delete-start"]);

  releaseDelete();
  await writer;
  await flush();
  expect(order).toEqual(["delete-start", "delete-done", "agent-write"]);
  expect(queue.operation(deleteId)).toBeNull();
});

test("queue ignores NOT_FOUND on cancel and reports other cancel failures", async () => {
  let mode: "not_found" | "internal" = "internal";
  const failures: AppError[] = [];
  const queue = createOperationQueue({
    cancelTask: () => {
      if (mode === "not_found") {
        throw { code: "NOT_FOUND", message: "operation was not found", retryable: false };
      }
      throw { code: "INTERNAL", message: "worker stopped", retryable: false };
    },
    onCancelFailed: (error) => failures.push(error),
  });

  const id = queue.start({
    kind: "rename",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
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

test("queued cancellation never runs or registers a native task", async () => {
  const requested: string[] = [];
  const registered: string[] = [];
  const ran: string[] = [];
  const queue = createOperationQueue({
    cancelTask: (id) => requested.push(id),
    registerTask: (id) => {
      registered.push(id);
    },
    unregisterTask: () => {},
  });
  let finishFirst!: () => void;
  const firstId = queue.start({
    kind: "install",
    run: (context) => {
      ran.push(context.id);
      return new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    },
  });
  const secondId = queue.start({
    kind: "import_url",
    run: (context) => {
      ran.push(context.id);
      return Promise.resolve();
    },
  });
  await flush();

  queue.cancel(secondId);
  expect(queue.operation(secondId)).toBeNull();
  expect(requested).toEqual([]);
  expect(registered).toEqual([firstId]);

  finishFirst();
  await flush();
  expect(ran).toEqual([firstId]);
  expect(registered).toEqual([firstId]);
});

test("cancelling while the native task registers settles without running", async () => {
  let releaseRegister!: () => void;
  const unregistered: string[] = [];
  const accepted: string[] = [];
  const queue = createOperationQueue({
    cancelTask: (id) => accepted.push(id),
    registerTask: () =>
      new Promise<void>((resolve) => {
        releaseRegister = resolve;
      }),
    unregisterTask: (id) => {
      unregistered.push(id);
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

  releaseRegister();
  await flush();
  expect(ran).toBe(false);
  expect(queue.operation(id)).toBeNull();
  expect(unregistered).toEqual([id]);
});

test("background tasks stay outside the operation list and yield to network operations", async () => {
  const pending = deferred<string>();
  const requested: string[] = [];
  const registered: string[] = [];
  const unregistered: string[] = [];
  const queue = createOperationQueue({
    cancelTask: (id) => requested.push(id),
    registerTask: (id) => {
      registered.push(id);
    },
    unregisterTask: (id) => {
      unregistered.push(id);
    },
  });
  let context: OperationContext | null = null;
  const background = queue.runBackground((current) => {
    context = current;
    return pending.promise;
  });
  await flush();

  expect(queue.operations()).toEqual({});
  expect(registered.length).toBe(1);
  const backgroundId = registered[0];
  expect(context!.id).toBe(backgroundId);
  context!.onEvent({ type: "progress", progress: progress("checking") });
  expect(queue.operations()).toEqual({});

  let releaseUser!: () => void;
  const userId = queue.start({
    kind: "install",
    run: () =>
      new Promise<void>((resolve) => {
        releaseUser = resolve;
      }),
  });
  expect(requested).toContain(backgroundId);
  expect(context!.isCancelRequested()).toBe(true);

  pending.reject({ code: "CANCELLED", message: "operation was cancelled", retryable: false });
  await flush(10);
  expect(await background.outcome).toEqual({ status: "cancelled" });
  expect(unregistered).toEqual([backgroundId]);
  expect(Object.keys(queue.operations())).toEqual([userId]);

  releaseUser();
  await flush();
});

test("background tasks cancelled while registering never run and still unregister", async () => {
  let registeredFlag = false;
  let releaseRegister!: () => void;
  const cancelAttempts: string[] = [];
  const unregistered: string[] = [];
  const queue = createOperationQueue({
    cancelTask: (id) => {
      cancelAttempts.push(id);
      if (!registeredFlag) {
        throw { code: "NOT_FOUND", message: "operation was not found", retryable: false };
      }
    },
    registerTask: () =>
      new Promise<void>((resolve) => {
        releaseRegister = () => {
          registeredFlag = true;
          resolve();
        };
      }),
    unregisterTask: (id) => {
      unregistered.push(id);
    },
  });
  let ran = false;
  const background = queue.runBackground(() => {
    ran = true;
    return Promise.resolve();
  });
  await flush(3);
  background.cancel();
  expect(cancelAttempts.length).toBe(1);

  releaseRegister();
  await flush(10);
  expect(ran).toBe(false);
  expect(await background.outcome).toEqual({ status: "cancelled" });
  expect(cancelAttempts.length).toBe(2);
  expect(cancelAttempts[1]).toBe(cancelAttempts[0]);
  expect(unregistered).toEqual([cancelAttempts[0]]);
});

test("background tasks requested during a network operation settle cancelled without registering", async () => {
  const registered: string[] = [];
  const queue = createOperationQueue({
    cancelTask: () => {},
    registerTask: (id) => {
      registered.push(id);
    },
  });
  let releaseUser!: () => void;
  queue.start({
    kind: "install",
    run: () =>
      new Promise<void>((resolve) => {
        releaseUser = resolve;
      }),
  });
  await flush();
  const registeredUserTask = [...registered];

  let ran = false;
  const background = queue.runBackground(() => {
    ran = true;
    return Promise.resolve("done");
  });
  expect(await background.outcome).toEqual({ status: "cancelled" });
  expect(registered).toEqual(registeredUserTask);
  expect(ran).toBe(false);

  releaseUser();
  await flush();
});

test("deployments of different entries run concurrently during a slow copy on the same target", async () => {
  const queue = createOperationQueue({ cancelTask: () => {} });
  const root = "/agents/claude/skills";
  const copyGate = deferred<void>();
  const order: string[] = [];

  const copyId = queue.start({
    kind: "deploy",
    locks: deploymentLocks(root, "skill-a"),
    run: async () => {
      order.push("copy-start");
      await copyGate.promise;
      order.push("copy-end");
    },
  });
  await flush();
  expect(queue.operation(copyId)?.state).toBe("running");

  const linkId = queue.start({
    kind: "deploy",
    locks: deploymentLocks(root, "skill-b"),
    run: async () => {
      order.push("link");
    },
  });
  await flush();
  expect(order).toEqual(["copy-start", "link"]);
  expect(queue.operation(linkId)).toBeNull();
  expect(queue.operation(copyId)?.state).toBe("running");

  // The same Skill's source folder is shared across different targets too.
  const otherTargetId = queue.start({
    kind: "deploy",
    locks: deploymentLocks("/agents/codex/skills", "skill-a"),
    run: async () => {
      order.push("other-target-link");
    },
  });
  await flush();
  expect(queue.operation(otherTargetId)).toBeNull();

  copyGate.resolve();
  await flush();
  expect(order).toEqual(["copy-start", "link", "other-target-link", "copy-end"]);
  expect(queue.operation(copyId)).toBeNull();
});

test("deployments of the same entry serialize and queued work can be cancelled", async () => {
  const queue = createOperationQueue({ cancelTask: () => {} });
  const root = "/agents/claude/skills";
  const firstGate = deferred<void>();
  let secondRan = false;

  const firstId = queue.start({
    kind: "deploy",
    locks: deploymentLocks(root, "skill-a"),
    run: () => firstGate.promise,
  });
  const secondId = queue.start({
    kind: "undeploy",
    locks: deploymentLocks(root, "skill-a"),
    run: async () => {
      secondRan = true;
    },
  });
  await flush(4);
  expect(queue.operation(firstId)?.state).toBe("running");
  expect(queue.operation(secondId)?.state).toBe("queued");

  // Another entry queued behind the cancelled one can still proceed after first finishes.
  queue.cancel(secondId);
  expect(queue.operation(secondId)).toBeNull();

  let thirdRan = false;
  const thirdId = queue.start({
    kind: "deploy",
    locks: deploymentLocks(root, "skill-a"),
    run: async () => {
      thirdRan = true;
    },
  });
  await flush(4);
  expect(queue.operation(thirdId)?.state).toBe("queued");

  firstGate.resolve();
  await flush(40);
  expect(secondRan).toBe(false);
  expect(thirdRan).toBe(true);
  expect(queue.operation(thirdId)).toBeNull();
});
