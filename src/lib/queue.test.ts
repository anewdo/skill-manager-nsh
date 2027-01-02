import { expect, test } from "nsh/test";
import { createOperationQueue, pendingOperations, updatingSkillIds, type OperationQueueOptions } from "./queue";
import { agentKeysForTargets, busyDeploymentAgents } from "./deploy";
import { deploymentLocks, LIBRARY_WRITE_KEY, skillSourceLockKey, targetRootLockKey } from "./write-locks";
import type { AgentSummary, AppError, DeploymentAgent, OperationSnapshot, OperationContext, OperationTaskContext, OperationTerminal } from "./types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function trackedQueue(options: OperationQueueOptions) {
  const starts = new Map<string, ReturnType<typeof deferred<void>>>();
  const terminals = new Map<string, ReturnType<typeof deferred<OperationTerminal>>>();
  function started(id: string) {
    let value = starts.get(id);
    if (value === undefined) { value = deferred<void>(); starts.set(id, value); }
    return value;
  }
  function finished(id: string) {
    let value = terminals.get(id);
    if (value === undefined) { value = deferred<OperationTerminal>(); terminals.set(id, value); }
    return value;
  }
  return {
    ...createOperationQueue({ ...options,
      registerTask: (id) => { options.registerTask?.(id); started(id).resolve(); },
      onTerminal: (snapshot) => { options.onTerminal?.(snapshot); finished(snapshot.id).resolve(snapshot); },
    }),
    started: (id: string) => started(id).promise,
    finished: (id: string) => finished(id).promise,
  };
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
    const queue = trackedQueue({ cancelTask: () => {} });
    const busyAgents = () => [...busyDeploymentAgents(
      pendingOperations(Object.values(queue.operations())), {}, new Set(),
    )];
    const gate = deferred<void>();
    const firstId = queue.start({
      kind: "deploy", deploymentAgentKeys: members,
      locks: deploymentLocks("/shared/skills", "one"),
      run: () => gate.promise,
    });
    expect(busyAgents()).toEqual(["a", "b"]);
    await queue.started(firstId);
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
    expect((await queue.finished(firstId)).state).toBe(state);
    expect(busyAgents()).toEqual([]);
  }
});

test("updates track Skills from queueing through each terminal state and derive current deployed Agents", async () => {
  for (const state of ["succeeded", "failed", "cancelled"] as const) {
    const queue = trackedQueue({ cancelTask: () => {} });
    const gate = deferred<void>();
    const localGate = deferred<void>();
    const active = () => pendingOperations(Object.values(queue.operations()));
    const update = queue.start({ kind: "apply_update", updatingSkillIds: ["one"],
      run: () => gate.promise });
    const local = queue.start({ kind: "import_local", updatingSkillIds: ["two", "three"],
      run: () => localGate.promise });
    expect([...updatingSkillIds(active())]).toEqual(["one", "two", "three"]);
    const deployments: Record<string, DeploymentAgent[]> = {};
    expect([...busyDeploymentAgents(active(), deployments, updatingSkillIds(active()))]).toEqual([]);
    deployments.one = [{ key: "visible", display_name: "Visible" }, { key: "hidden", display_name: "Hidden" }];
    deployments.two = [{ key: "visible", display_name: "Visible" }];
    expect([...busyDeploymentAgents(active(), deployments, updatingSkillIds(active()))]).toEqual(["visible", "hidden"]);
    await Promise.all([queue.started(update), queue.started(local)]);
    expect([...updatingSkillIds(active())]).toEqual(["one", "two", "three"]);
    if (state === "succeeded") gate.resolve();
    else {
      if (state === "cancelled") queue.cancel(update);
      gate.reject({ code: state === "cancelled" ? "CANCELLED" : "IO", message: state, retryable: false });
    }
    expect((await queue.finished(update)).state).toBe(state);
    expect([...updatingSkillIds(active())]).toEqual(["two", "three"]);
    expect([...busyDeploymentAgents(active(), deployments, updatingSkillIds(active()))]).toEqual(["visible"]);
    queue.cancel(local);
    localGate.reject({ code: "CANCELLED", message: "cancelled", retryable: false });
    expect((await queue.finished(local)).state).toBe("cancelled");
    expect([...updatingSkillIds(active())]).toEqual([]);
    expect([...busyDeploymentAgents(active(), deployments, updatingSkillIds(active()))]).toEqual([]);
  }
});

test("a deployment queued before an update finishes before the update commits", async () => {
  const queue = trackedQueue({ cancelTask: () => {} });
  const deployed = deferred<void>();
  const writes: string[] = [];
  const deployment = queue.start({ kind: "deploy", deploymentAgentKeys: ["agent"],
    locks: deploymentLocks("/agent/skills", "one"),
    run: async () => { await deployed.promise; writes.push("deploy"); },
  });
  await queue.started(deployment);
  const update = queue.start({ kind: "apply_update", updatingSkillIds: ["one"],
    run: (task) => task.runWithWriteLock(async () => { writes.push("update"); },
      { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] }),
  });
  await queue.started(update);
  expect(writes).toEqual([]);
  expect(queue.operation(update)?.state).toBe("running");
  deployed.resolve();
  expect((await queue.finished(update)).state).toBe("succeeded");
  expect(writes).toEqual(["deploy", "update"]);
});

test("dangling cleanup waits for library writes and excludes deployment into its directory", async () => {
  const queue = trackedQueue({ cancelTask: () => {} });
  const order: string[] = [];
  const libraryGate = deferred<void>();
  const libraryStarted = deferred<void>();
  const library = queue.runWithWriteLock(async () => {
    libraryStarted.resolve();
    await libraryGate.promise;
    order.push("library");
  }, { exclusive: [LIBRARY_WRITE_KEY] });
  await libraryStarted.promise;
  const cleanupGate = deferred<string | null>();
  const id = queue.start({
    kind: "clear_dangling_link", label: { name: "broken", source: "Agent" },
    locks: { exclusive: [LIBRARY_WRITE_KEY, targetRootLockKey("/agent/skills")] },
    run: async () => {
      order.push("cleanup-start");
      const result = await cleanupGate.promise;
      order.push("cleanup-end");
      return result;
    },
  });
  libraryGate.resolve();
  await library;
  await queue.started(id);
  const deployment = queue.start({
    kind: "deploy", locks: deploymentLocks("/agent/skills", "one"), run: async () => { order.push("deploy"); },
  });
  cleanupGate.resolve(null);
  expect((await queue.finished(id)).state).toBe("succeeded");
  await queue.finished(deployment);
  expect(order).toEqual(["library", "cleanup-start", "cleanup-end", "deploy"]);
  expect(queue.operation(deployment)).toBeNull();
});

test("queue tracks progress, result and terminal callbacks", async () => {
  const pending = deferred<string>();
  const terminals: OperationSnapshot[] = [];
  const queue = trackedQueue({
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
  await queue.started(id);

  expect(queue.operation(id)?.state).toBe("running");
  expect(queue.operation(id)?.label?.name).toBe("Demo");
  expect(queue.operation(id)?.progress?.phase).toBe("downloading");

  pending.resolve("installed");
  await queue.finished(id);

  expect(queue.operation(id)).toBeNull();
  expect(terminals[0].result).toBe("installed");
  expect(terminals.length).toBe(1);
});

test("released tasks forward late change events while ignoring progress", async () => {
  let forward!: OperationContext["onEvent"];
  const changed: string[] = [];
  const done = deferred<OperationTerminal<string>>();
  let terminalCount = 0;
  const queue = trackedQueue({
    cancelTask: () => {},
    onProgress: () => changed.push("progress"),
  });
  queue.start({ kind: "install", run: async (context) => { forward = context.onEvent; return "done"; },
    onTerminal: (snapshot) => {
      terminalCount += 1;
      done.resolve(snapshot);
    },
  }, (event) => changed.push(event.type === "library-changed" ? "library" : "deployment"));
  const result = await done.promise;
  expect(result.state).toBe("succeeded");
  expect(result.result).toBe("done");
  expect(queue.operations()).toEqual({});
  forward({ type: "library-changed" });
  forward({ type: "deployment-changed" });
  forward({ type: "progress", progress: progress("downloading") });
  expect(changed).toEqual(["library", "deployment"]);
  expect(terminalCount).toBe(1);
  expect(queue.operations()).toEqual({});
});

test("network operations are FIFO while local import and deletion run during a download", async () => {
  const queue = trackedQueue({ cancelTask: () => {} });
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
  await Promise.all([queue.started(ids[0]), queue.finished(local), queue.finished(deletion)]);
  expect(started[0]).toBe("install");
  expect(started.slice(1).sort()).toEqual(["delete", "import_local"]);
  expect(queue.operation(local)).toBeNull();
  expect(queue.operation(deletion)).toBeNull();
  expect(ids.slice(1).map((id) => queue.operation(id)?.state)).toEqual(["queued", "queued", "queued"]);
  for (let index = 0; index < gates.length; index += 1) {
    gates[index].resolve();
    await queue.finished(ids[index]);
    if (index + 1 < gates.length) await queue.started(ids[index + 1]);
    expect(queue.operation(ids[index])).toBeNull();
    expect(started.filter((kind) => kind !== "delete" && kind !== "import_local"))
      .toEqual(kinds.slice(0, Math.min(index + 2, kinds.length)));
  }
});

test("cancelling a deletion waiting for a deployed Skill releases unrelated library commits", async () => {
  const queue = trackedQueue({ cancelTask: () => {} });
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
  await queue.started(install);
  expect(queue.operation(deletion)?.state).toBe("queued");
  expect(queue.operation(install)?.state).toBe("running");
  queue.cancel(deletion);
  await queue.finished(install);
  expect(queue.operation(deletion)).toBeNull();
  expect(queue.operation(install)).toBeNull();
  expect(queue.operation(deployment)?.state).toBe("running");
  deploymentGate.resolve();
  await queue.finished(deployment);
});

test("terminal callbacks distinguish successful null cleanup results from backup warning paths", async () => {
  const queue = trackedQueue({ cancelTask: () => {} });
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
  const queue = trackedQueue({
    cancelTask: (id) => requested.push(id),
    onTerminal: (snapshot) => terminals.push(snapshot),
  });
  const started = deferred<OperationTaskContext>();

  const id = queue.start({
    kind: "delete",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
    run: (current) => {
      started.resolve(current);
      return pending.promise;
    },
  });
  const context = await started.promise;

  queue.cancel(id);
  expect(requested).toEqual([id]);
  expect(queue.operation(id)?.cancel_requested).toBe(true);
  expect(queue.operation(id)?.state).toBe("running");
  expect(context.isCancelRequested()).toBe(true);

  pending.reject({ code: "CANCELLED", message: "operation was cancelled", retryable: false });
  await queue.finished(id);

  expect(queue.operation(id)).toBeNull();
  expect(terminals[0].error?.code).toBe("CANCELLED");
  expect(terminals.map((snapshot) => snapshot.state)).toEqual(["cancelled"]);
});

test("queue start defers run and settles a synchronous throw as failed", async () => {
  let ran = false;
  const queue = trackedQueue({ cancelTask: () => {} });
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
  const terminal = await queue.finished(id);
  expect(ran).toBe(true);
  expect(terminal.state).toBe("failed");
  expect(terminal.error?.code).toBe("CONFLICT");
  expect(queue.operation(id)).toBeNull();
});

test("a network task cancelled while waiting for the write lock releases the queue without committing", async () => {
  let releaseDelete!: () => void;
  const queue = trackedQueue({ cancelTask: () => {} });
  const deleteId = queue.start({
    kind: "delete",
    locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] },
    run: () =>
      new Promise<void>((resolve) => {
        releaseDelete = resolve;
      }),
  });
  await queue.started(deleteId);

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
  await queue.started(installId);

  queue.cancel(installId);
  await queue.finished(installId);
  expect(queue.operation(installId)).toBeNull();
  const next = queue.start({ kind: "check_updates", run: async () => "checked" });
  await queue.finished(next);
  expect(queue.operation(next)).toBeNull();
  expect(queue.operation(deleteId)?.state).toBe("running");
  releaseDelete();
  await queue.finished(deleteId);

  expect(committed).toBe(false);
  expect(queue.operation(deleteId)).toBeNull();
  expect(queue.operation(installId)).toBeNull();
});

test("direct library writes wait for a running deletion", async () => {
  let releaseDelete!: () => void;
  const order: string[] = [];
  const queue = trackedQueue({ cancelTask: () => {} });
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
  await queue.started(deleteId);

  const writer = queue.runWithWriteLock(async () => {
    order.push("agent-write");
  });
  expect(order).toEqual(["delete-start"]);

  releaseDelete();
  await writer;
  await queue.finished(deleteId);
  expect(order).toEqual(["delete-start", "delete-done", "agent-write"]);
  expect(queue.operation(deleteId)).toBeNull();
});

test("queue ignores NOT_FOUND on cancel and reports other cancel failures", async () => {
  let mode: "not_found" | "internal" = "internal";
  const failures: AppError[] = [];
  const queue = trackedQueue({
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
  await queue.started(id);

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
  const queue = trackedQueue({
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
  await queue.started(firstId);

  queue.cancel(secondId);
  expect(queue.operation(secondId)).toBeNull();
  expect(requested).toEqual([]);
  expect(registered).toEqual([firstId]);

  finishFirst();
  await queue.finished(firstId);
  expect(ran).toEqual([firstId]);
  expect(registered).toEqual([firstId]);
});

test("background tasks stay outside the operation list and yield to network operations", async () => {
  const pending = deferred<string>();
  const requested: string[] = [];
  const registered: string[] = [];
  const unregistered: string[] = [];
  const queue = trackedQueue({
    cancelTask: (id) => requested.push(id),
    registerTask: (id) => {
      registered.push(id);
    },
    unregisterTask: (id) => {
      unregistered.push(id);
    },
  });
  const started = deferred<OperationContext>();
  const background = queue.runBackground((current) => {
    started.resolve(current);
    return pending.promise;
  });
  const context = await started.promise;

  expect(queue.operations()).toEqual({});
  expect(registered.length).toBe(1);
  const backgroundId = registered[0];
  expect(context.id).toBe(backgroundId);
  context.onEvent({ type: "progress", progress: progress("checking") });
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
  expect(context.isCancelRequested()).toBe(true);

  pending.reject({ code: "CANCELLED", message: "operation was cancelled", retryable: false });
  expect(await background.outcome).toEqual({ status: "cancelled" });
  expect(unregistered).toEqual([backgroundId]);
  expect(Object.keys(queue.operations())).toEqual([userId]);

  await queue.started(userId);
  releaseUser();
  await queue.finished(userId);
});

test("background tasks requested during a network operation settle cancelled without registering", async () => {
  const registered: string[] = [];
  const queue = trackedQueue({
    cancelTask: () => {},
    registerTask: (id) => {
      registered.push(id);
    },
  });
  let releaseUser!: () => void;
  const userId = queue.start({
    kind: "install",
    run: () =>
      new Promise<void>((resolve) => {
        releaseUser = resolve;
      }),
  });
  await queue.started(userId);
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
  await queue.finished(userId);
});

test("synchronous registration and run failures release locks and registered tokens", async () => {
  const failure = { code: "CONFLICT", message: "duplicate token", retryable: false };
  let rejectRegistration = true;
  const unregistered: string[] = [];
  const queue = trackedQueue({ cancelTask: () => {},
    registerTask: () => { if (rejectRegistration) throw failure; },
    unregisterTask: (id) => { unregistered.push(id); },
  });
  let ran = false;
  const locks = { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey("one")] };
  const first = queue.start({ kind: "rename", locks, run: async () => { ran = true; } });
  expect((await queue.finished(first)).error).toEqual(failure);
  expect(ran).toBe(false);
  expect(unregistered).toEqual([]);
  rejectRegistration = false;
  const second = queue.start({ kind: "rename", locks, run: () => { throw failure; } });
  expect((await queue.finished(second)).error).toEqual(failure);
  expect(unregistered).toEqual([second]);
  await queue.runWithWriteLock(async () => {}, locks);
});

test("background registration failures reject without unregistering and successful runs release once", async () => {
  const failure = new Error("registration failed");
  let rejectRegistration = true;
  const unregistered: string[] = [];
  const queue = trackedQueue({ cancelTask: () => {},
    registerTask: () => { if (rejectRegistration) throw failure; },
    unregisterTask: (id) => { unregistered.push(id); },
  });
  let ran = false;
  await expect(queue.runBackground(async () => { ran = true; }).outcome).rejects.toMatchObject({ message: "registration failed" });
  expect(ran).toBe(false);
  expect(unregistered).toEqual([]);
  rejectRegistration = false;
  const cancelled = queue.runBackground(async () => { ran = true; });
  cancelled.cancel();
  expect(await cancelled.outcome).toEqual({ status: "cancelled" });
  expect(ran).toBe(false);
  expect(unregistered).toEqual([]);
  let id = "";
  await expect(queue.runBackground(async (context) => { id = context.id; throw new Error("run failed"); }).outcome)
    .rejects.toThrow("run failed");
  expect(unregistered).toEqual([id]);
  expect(await queue.runBackground(async () => "done").outcome).toEqual({ status: "completed", value: "done" });
  expect(unregistered.length).toBe(2);
});

test("deployments of different entries run concurrently during a slow copy on the same target", async () => {
  const queue = trackedQueue({ cancelTask: () => {} });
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
  await queue.started(copyId);
  expect(queue.operation(copyId)?.state).toBe("running");

  const linkId = queue.start({
    kind: "deploy",
    locks: deploymentLocks(root, "skill-b"),
    run: async () => {
      order.push("link");
    },
  });
  await queue.finished(linkId);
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
  await queue.finished(otherTargetId);
  expect(queue.operation(otherTargetId)).toBeNull();

  copyGate.resolve();
  await queue.finished(copyId);
  expect(order).toEqual(["copy-start", "link", "other-target-link", "copy-end"]);
  expect(queue.operation(copyId)).toBeNull();
});

test("deployments of the same entry serialize and queued work can be cancelled", async () => {
  const queue = trackedQueue({ cancelTask: () => {} });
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
  await queue.started(firstId);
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
  expect(queue.operation(thirdId)?.state).toBe("queued");

  firstGate.resolve();
  await queue.finished(thirdId);
  expect(secondRan).toBe(false);
  expect(thirdRan).toBe(true);
  expect(queue.operation(thirdId)).toBeNull();
});
