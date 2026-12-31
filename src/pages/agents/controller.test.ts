import { expect, test } from "nsh/test";
import { AgentsNative, FsNative, StoreNative, TasksNative } from "skills-manager-nsh-native";
import type { DirectoryScan, PathInfo, PendingInspection } from "../../lib/types";
import { createAppStore } from "../../store";
import { createAgentsController } from "./controller";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("cleanup replaces a slow same-target scan and late deployment events do not scan twice", async () => {
  const original = { dataDir: Object.getOwnPropertyDescriptor(process, "dataDir"),
    scan: FsNative.scanSkillDirectory, inspection: AgentsNative.inspectPending, clear: AgentsNative.clearDanglingLink,
    deployments: StoreNative.deploymentsForRoot, pairs: StoreNative.deploymentPairs, records: StoreNative.agentRecords,
    adapters: AgentsNative.adapters, register: TasksNative.register, unregister: TasksNative.unregister };
  const info: PathInfo = { exists: true, isLink: false, isDir: true, isFile: false,
    linkTarget: null, canonical: null, dangling: false, targetExists: true, targetIsDir: true,
    targetError: null, error: null, linkError: null, canonicalError: null };
  const entry = { name: "broken", path: "D:/isolated/agent/broken", metadata: null,
    info: { ...info, isLink: true, isDir: false, dangling: true, targetExists: false,
      targetIsDir: false, linkTarget: "D:/isolated/missing" } };
  const slow = deferred<DirectoryScan>();
  let scans = 0;
  let removed = false;
  let inspection: Promise<PendingInspection> | null = null;
  let late!: Parameters<typeof AgentsNative.clearDanglingLink>[5];
  Object.defineProperty(process, "dataDir", { value: "D:/isolated", configurable: true });
  TasksNative.register = () => {};
  TasksNative.unregister = () => {};
  AgentsNative.adapters = () => [];
  AgentsNative.inspectPending = async () => inspection === null ? { paused: false, notes: [] } : await inspection;
  StoreNative.deploymentsForRoot = async () => [];
  StoreNative.deploymentPairs = async () => [];
  StoreNative.agentRecords = async () => [];
  FsNative.scanSkillDirectory = async () => {
    if (++scans === 2) return await slow.promise;
    return { root: info, entries: removed ? [] : [entry], truncated: false };
  };
  AgentsNative.clearDanglingLink = async (_agent, _scope, _root, _name, _id, onEvent) => {
    removed = true; late = onEvent; return null;
  };
  try {
    const store = createAppStore();
    store.agents.set([{ key: "agent", display_name: "Agent", is_custom: true, detected: true,
      visible: true, main_path: "D:/isolated", skills_path: "D:/isolated/agent",
      project_skills_relative: ".agent/skills", path_exists: true }]);
    store.selectedAgentKey.set("agent");
    const controller = createAgentsController(store);
    await settle();
    const staleEntry = controller.entries()[0];
    const manualInspection = deferred<PendingInspection>();
    inspection = manualInspection.promise;
    controller.refresh();
    await settle();
    expect(scans).toBe(2);
    expect(controller.entries().length).toBe(1);
    expect(controller.busy()).toBe(true);
    expect(controller.pendingInspection().paused).toBe(false);
    expect(controller.cleanupDisabled(staleEntry)).toBe(true);
    manualInspection.resolve({ paused: false, notes: [] });
    await settle();
    const automaticInspection = deferred<PendingInspection>();
    inspection = automaticInspection.promise;
    controller.clearDanglingLink(staleEntry);
    await settle();
    expect(controller.busy()).toBe(false);
    expect(controller.drawerBusy()).toBe(false);
    expect(controller.pendingInspection().paused).toBe(false);
    expect(controller.cleanupDisabled(staleEntry)).toBe(false);
    late({ type: "deployment-changed" });
    await settle();
    expect(scans).toBe(3);
    automaticInspection.resolve({ paused: true, notes: ["blocked"] });
    await settle();
    expect(controller.cleanupDisabled(staleEntry)).toBe(true);
    slow.resolve({ root: info, entries: [entry], truncated: false });
    await settle();
    expect(controller.entries()).toEqual([]);
  } finally {
    if (original.dataDir !== undefined) Object.defineProperty(process, "dataDir", original.dataDir);
    else Reflect.deleteProperty(process, "dataDir");
    FsNative.scanSkillDirectory = original.scan;
    AgentsNative.inspectPending = original.inspection;
    AgentsNative.clearDanglingLink = original.clear;
    StoreNative.deploymentsForRoot = original.deployments;
    StoreNative.deploymentPairs = original.pairs;
    StoreNative.agentRecords = original.records;
    AgentsNative.adapters = original.adapters;
    TasksNative.register = original.register;
    TasksNative.unregister = original.unregister;
  }
});
