import { expect, test } from "nsh/test";
import { AppNative, LibraryNative, SourcesNative, TasksNative } from "skills-manager-nsh-native";
import type { InstalledSkill, SkillSource, StagedSkill } from "../lib/types";
import { createAppStore } from "./index";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("restarting a resolved marketplace source releases its old retry and shares one pending status", async () => {
  const original = { register: TasksNative.register, cancel: AppNative.cancelTask, unregister: TasksNative.unregister,
    validate: LibraryNative.validateInstallSource, download: SourcesNative.download };
  let started = deferred();
  let finished = deferred();
  let download = deferred<StagedSkill>();
  let attempts = 0;
  TasksNative.register = () => {};
  AppNative.cancelTask = () => {};
  TasksNative.unregister = () => finished.resolve();
  LibraryNative.validateInstallSource = async (source) => source;
  SourcesNative.download = async () => { attempts += 1; started.resolve(); return await download.promise; };
  const source: SkillSource = { sourceType: "github", repository: "owner/repo", marketplaceSkillId: "market-name",
    sourceKey: "github:owner/repo/market-name", subpath: null };
  const resolved: SkillSource = { ...source, sourceKey: "github:owner/repo/skills/real-directory", subpath: "skills/real-directory" };
  const label = { name: "market-name", source: "owner/repo" };
  try {
    const store = createAppStore();
    store.startInstall(source, label);
    await started.promise;
    download.reject({ code: "NETWORK", message: "offline", retryable: true });
    await finished.promise;
    const failed = store.downloads.queue()[0].id;
    expect(store.installStatus(source)).toBe("available");
    started = deferred();
    finished = deferred();
    download = deferred<StagedSkill>();
    store.startInstall(resolved, label);
    store.retryOperation(failed);
    await started.promise;
    expect(store.downloads.queue().length).toBe(1);
    expect(store.downloads.queue()[0].id === failed).toBe(false);
    expect(store.installStatus(source)).toBe("installing");
    expect(store.installStatus(resolved)).toBe("installing");
    expect(attempts).toBe(2);
    const pending = store.downloads.queue()[0].id;
    store.cancelOperation(pending);
    download.reject({ code: "CANCELLED", message: "cancelled", retryable: false });
    await finished.promise;
    expect(store.downloads.queue()).toEqual([]);
    expect(store.installStatus(source)).toBe("available");
    started = deferred();
    finished = deferred();
    download = deferred<StagedSkill>();
    store.startInstall(source, label);
    await started.promise;
    download.reject({ code: "NETWORK", message: "offline", retryable: true });
    await finished.promise;
    const stale = store.downloads.queue()[0].id;
    const installed: InstalledSkill = { id: "real-directory", displayName: "demo", rootRelpath: "real-directory", rootKey: "real-directory",
      source: resolved, installedRevision: null, remoteRevision: null, baselineHash: null, protectionHash: null,
      currentHash: null, localState: "clean", updateState: "unknown", updateCheckedAt: null,
      createdAt: 1, updatedAt: 1, lastError: null };
    store.skills.set([installed]);
    store.retryOperation(stale);
    store.startInstall(resolved, label);
    expect(store.downloads.queue()).toEqual([]);
    expect(store.installStatus(source)).toBe("installed");
    expect(attempts).toBe(3);
  } finally {
    TasksNative.register = original.register;
    AppNative.cancelTask = original.cancel;
    TasksNative.unregister = original.unregister;
    LibraryNative.validateInstallSource = original.validate;
    SourcesNative.download = original.download;
  }
});
