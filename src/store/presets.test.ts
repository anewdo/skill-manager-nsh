import { expect, test } from "nsh/test";
import { PresetsNative, TasksNative } from "skills-manager-nsh-native";
import { appError } from "../lib/errors";
import { presetMembershipLocks } from "../lib/write-locks";
import type { Preset } from "../lib/types";
import { createAppStore } from "./index";
import { reconcilePresetSelection } from "./presets";

function preset(id: string): Preset {
  return {
    id,
    name: id,
    skillIds: [],
    enabledTargets: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

test("the selected Preset stays while it exists and falls back to the first", () => {
  const presets = [preset("one"), preset("two")];
  expect(reconcilePresetSelection(presets, "two")).toBe("two");
  expect(reconcilePresetSelection(presets, "gone")).toBe("one");
  expect(reconcilePresetSelection(presets, null)).toBe("one");
  expect(reconcilePresetSelection([], "one")).toBe(null);
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("preset refresh keeps running presets busy and ignores older lists", async () => {
  const original = { list: PresetsNative.list, register: TasksNative.register, unregister: TasksNative.unregister };
  const reads: ReturnType<typeof deferred<Preset[]>>[] = [];
  PresetsNative.list = () => {
    const read = deferred<Preset[]>();
    reads.push(read);
    return read.promise;
  };
  TasksNative.register = () => {};
  TasksNative.unregister = () => {};
  try {
    const store = createAppStore();
    store.presets.set([preset("a"), preset("b")]);
    const a = deferred();
    const b = deferred();
    const aDone = deferred();
    const bDone = deferred();
    const input = { kind: "preset_sync" as const, locks: presetMembershipLocks([], "a", "x") };
    store.startPresetOperation("a", { ...input, run: () => a.promise, onTerminal: () => aDone.resolve() },
      { skillId: "x", included: true });
    store.startPresetOperation("b", { ...input, locks: presetMembershipLocks([], "b", "y"), run: () => b.promise, onTerminal: () => bDone.resolve() },
      { skillId: "y", included: true });
    expect(store.startPresetOperation("a", { ...input, run: async () => {} })).toBe(null);
    expect(store.presetSync().a.membership?.skillId).toBe("x");
    expect(store.presetSync().b.membership?.skillId).toBe("y");

    a.resolve();
    await aDone.promise;
    expect(store.presetSync().a.phase).toBe("refreshing");
    expect(store.startPresetOperation("a", { ...input, run: async () => {} })).toBe(null);
    const latest = store.refreshPresets();
    const updatedA = { ...preset("a"), skillIds: ["x"] };
    reads[1].resolve([updatedA, preset("b")]);
    await latest;
    expect(store.presetSync().a).toBe(undefined);
    expect(store.presetSync().b.phase).toBe("running");
    expect(store.presetSync().b.membership?.skillId).toBe("y");
    reads[0].resolve([preset("a"), preset("b")]);
    await reads[0].promise;
    expect(store.presets()[0]).toEqual(updatedA);

    b.resolve();
    await bDone.promise;
    reads[2].resolve([updatedA, { ...preset("b"), skillIds: ["y"] }]);
    await reads[2].promise;
    expect(store.presetSync()).toEqual({});
  } finally {
    PresetsNative.list = original.list;
    TasksNative.register = original.register;
    TasksNative.unregister = original.unregister;
  }
});

test("cancelled preset writes require a successful refresh before another submission", async () => {
  const original = { list: PresetsNative.list, register: TasksNative.register, unregister: TasksNative.unregister };
  const refresh = deferred<Preset[]>();
  PresetsNative.list = () => refresh.promise;
  TasksNative.register = () => {};
  TasksNative.unregister = () => {};
  try {
    const store = createAppStore();
    const done = deferred();
    const input = { kind: "preset_sync" as const, locks: presetMembershipLocks([], "a", "x"), run: async () => { throw appError("CANCELLED", "cancelled"); } };
    store.startPresetOperation("a", { ...input, onTerminal: () => done.resolve() });
    await done.promise;
    refresh.reject(appError("IO", "list failed"));
    await refresh.promise.catch(() => {});
    expect(store.presetSync().a.phase).toBe("failed");
    expect(store.startPresetOperation("a", input)).toBe(null);
    PresetsNative.list = async () => [preset("a")];
    await store.refreshPresets();
    expect(store.presetSync()).toEqual({});
  } finally {
    PresetsNative.list = original.list;
    TasksNative.register = original.register;
    TasksNative.unregister = original.unregister;
  }
});
