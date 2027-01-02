import { expect, test } from "nsh/test";
import { LibraryNative, SourcesNative, TasksNative } from "skills-manager-nsh-native";
import type { InstalledSkill, RepositorySnapshot, SkillSource, StagedSkill } from "../lib/types";
import { createAppStore } from "./index";
import { loadSkillPreview } from "../lib/market";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("install notification retries survive task cleanup and prevent duplicate pending installs", async () => {
  const original = { register: TasksNative.register, cancel: TasksNative.cancel, unregister: TasksNative.unregister,
    validate: LibraryNative.validateInstallSource, commit: LibraryNative.commitPrepared,
    stage: SourcesNative.stageSnapshot, fetch: SourcesNative.fetchSnapshot };
  let started = deferred();
  let finished = deferred();
  let download = deferred<StagedSkill>();
  let attempts = 0;
  TasksNative.register = () => {};
  TasksNative.cancel = () => {};
  TasksNative.unregister = () => finished.resolve();
  LibraryNative.validateInstallSource = async (source) => source;
  SourcesNative.fetchSnapshot = async () => ({ reference: "refs/heads/main", revision: "store-rev", dispose() {} } as RepositorySnapshot);
  SourcesNative.stageSnapshot = async () => { attempts += 1; started.resolve(); return await download.promise; };
  const source: SkillSource = { sourceType: "github", repository: "owner/repo", marketplaceSkillId: "market-name",
    sourceKey: "github:owner/repo/market-name", subpath: null };
  const resolved: SkillSource = { ...source, sourceKey: "github:owner/repo/skills/real-directory", subpath: "skills/real-directory" };
  const label = { name: "market-name", source: "owner/repo" };
  const installed: InstalledSkill = { id: "real-directory", displayName: "demo", rootRelpath: "real-directory", rootKey: "real-directory",
    source: resolved, installedRevision: null, remoteRevision: null, baselineHash: null, protectionHash: null,
    currentHash: null, localState: "clean", updateState: "unknown", updateCheckedAt: null,
    createdAt: 1, updatedAt: 1, lastError: null };
  LibraryNative.commitPrepared = async () => ({ skill: installed, reused: false, updated: false, unmanagedCopy: null, copyFailures: [] });
  try {
    const store = createAppStore();
    store.startInstall(source, label);
    await started.promise;
    download.reject({ code: "NETWORK", message: "offline", retryable: true });
    await finished.promise;
    const failed = store.notifications()[0];
    expect(store.downloads.queue()).toEqual([]);
    expect(store.installStatus(source)).toBe("available");
    started = deferred();
    finished = deferred();
    download = deferred<StagedSkill>();
    store.startInstall(resolved, label);
    failed.retry?.();
    await started.promise;
    expect(store.downloads.queue().length).toBe(1);
    expect(store.retryingNotifications().has(failed.id)).toBe(true);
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
    const stale = store.notifications()[0];
    expect(store.notifications().length).toBe(1);
    expect(stale.id).toBe(failed.id);
    expect(store.downloads.queue()).toEqual([]);
    started = deferred();
    finished = deferred();
    download = deferred<StagedSkill>();
    stale.retry?.();
    stale.retry?.();
    await started.promise;
    expect(attempts).toBe(4);
    expect(store.retryingNotifications().has(stale.id)).toBe(true);
    expect(store.downloads.queue().length).toBe(1);
    download.reject({ code: "IO", message: "locked", retryable: false });
    await finished.promise;
    expect(store.notifications().length).toBe(1);
    expect(store.notifications()[0].id).toBe(stale.id);
    expect(store.notifications()[0].createdAt).toBe(stale.createdAt);
    expect(store.notifications()[0].message).toBe(store.text("error.io"));
    expect(store.retryingNotifications().size).toBe(0);
    started = deferred();
    finished = deferred();
    download = deferred<StagedSkill>();
    store.notifications()[0].retry?.();
    await started.promise;
    store.clearNotifications();
    download.reject({ code: "NETWORK", message: "offline again", retryable: true });
    await finished.promise;
    expect(store.notifications().length).toBe(1);
    expect(store.notifications()[0].id === stale.id).toBe(false);
    expect(store.retryingNotifications().size).toBe(0);
    started = deferred();
    finished = deferred();
    download = deferred<StagedSkill>();
    store.startInstall(resolved, label);
    await started.promise;
    download.resolve({ dispose() {} } as StagedSkill);
    await finished.promise;
    expect(store.downloads.queue()).toEqual([]);
    expect(store.installStatus(source)).toBe("installed");
    expect(store.notifications()).toEqual([]);
    expect(store.toastMessage()?.tone).toBe("success");
    expect(attempts).toBe(6);
  } finally {
    TasksNative.register = original.register;
    TasksNative.cancel = original.cancel;
    TasksNative.unregister = original.unregister;
    LibraryNative.validateInstallSource = original.validate;
    LibraryNative.commitPrepared = original.commit;
    SourcesNative.stageSnapshot = original.stage;
    SourcesNative.fetchSnapshot = original.fetch;
  }
});

test("installed lineage conflicts show a warning notification without an ineffective retry", async () => {
  const original = { register: TasksNative.register, unregister: TasksNative.unregister,
    validate: LibraryNative.validateInstallSource };
  const finished = deferred();
  TasksNative.register = () => {};
  TasksNative.unregister = () => finished.resolve();
  LibraryNative.validateInstallSource = async () => {
    throw { code: "CONFLICT", message: "already installed", retryable: false, details: { skillId: "existing" } };
  };
  try {
    const store = createAppStore();
    store.startInstall({ sourceType: "github", repository: "conflict/repo", sourceKey: "github:conflict/repo/demo", subpath: "demo" },
      { name: "demo", source: "conflict/repo" });
    await finished.promise;
    expect(store.downloads.queue()).toEqual([]);
    expect(store.notifications().length).toBe(1);
    expect(store.notifications()[0].tone).toBe("warning");
    expect(store.notifications()[0].retry).toBeUndefined();
    expect(store.notifications()[0].title).toBe(store.text("notification.installFailed", { name: "demo" }));
  } finally {
    TasksNative.register = original.register;
    TasksNative.unregister = original.unregister;
    LibraryNative.validateInstallSource = original.validate;
  }
});

test("queued marketplace installs retain their preview through eviction and release it on cancellation", async () => {
  const original = { register: TasksNative.register, unregister: TasksNative.unregister, cancel: TasksNative.cancel,
    validate: LibraryNative.validateInstallSource, fetch: SourcesNative.fetchSnapshot,
    stage: SourcesNative.stageSnapshot, preview: SourcesNative.previewSnapshot, now: Date.now };
  const started = deferred();
  const download = deferred<StagedSkill>();
  const finished = deferred();
  const disposed: string[] = [];
  let clock = 1_000_000;
  Date.now = () => clock++;
  TasksNative.register = () => {};
  TasksNative.unregister = (id) => { if (!id.startsWith("preview-")) finished.resolve(); };
  TasksNative.cancel = () => {};
  LibraryNative.validateInstallSource = async (source) => source;
  SourcesNative.fetchSnapshot = async (source, reference, revision) => ({
    reference: reference ?? "refs/heads/main", revision: revision ?? "queue-commit",
    dispose: () => { disposed.push(source.repository!); },
  } as RepositorySnapshot);
  SourcesNative.previewSnapshot = async (snapshot, source) => ({ source,
    metadata: { name: "demo", description: "Preview" }, relativeRoot: "skills/demo",
    revision: snapshot.revision, reference: snapshot.reference, skillMd: "body" });
  SourcesNative.stageSnapshot = async () => { started.resolve(); return download.promise; };
  const makeSource = (repository: string) => SourcesNative.marketplaceSources([{ source: repository, skillId: "demo" }])[0];
  try {
    const store = createAppStore();
    const blocker = makeSource("queue/blocker");
    const target = makeSource("queue/target");
    store.startInstall(blocker, { name: "blocker", source: "queue/blocker" });
    await started.promise;
    const preview = await loadSkillPreview(target, { skills: [], dataDir: "D:/isolated" });
    store.startInstall(target, { name: "demo", source: "queue/target" }, preview);
    for (const repository of ["queue/other-one", "queue/other-two", "queue/other-three"]) {
      await loadSkillPreview(makeSource(repository), { skills: [], dataDir: "D:/isolated" });
    }
    expect(disposed.includes("queue/target")).toBe(false);
    const queued = store.downloads.queue().find((item) => item.state === "queued")!;
    store.cancelOperation(queued.id);
    expect(disposed.includes("queue/target")).toBe(true);
    store.cancelOperation(store.downloads.queue()[0].id);
    download.reject({ code: "CANCELLED", message: "cancelled", retryable: false });
    await finished.promise;
    expect(store.downloads.queue()).toEqual([]);
  } finally {
    TasksNative.register = original.register;
    TasksNative.unregister = original.unregister;
    TasksNative.cancel = original.cancel;
    LibraryNative.validateInstallSource = original.validate;
    SourcesNative.fetchSnapshot = original.fetch;
    SourcesNative.stageSnapshot = original.stage;
    SourcesNative.previewSnapshot = original.preview;
    Date.now = original.now;
  }
});
