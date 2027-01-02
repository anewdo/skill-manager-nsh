import { expect, test } from "nsh/test";
import { effect } from "nsh";
import { FsNative, LibraryNative, SourcesNative, StoreNative } from "skills-manager-nsh-native";
import { appError } from "../../lib/errors";
import type { StartOperationInput } from "../../lib/queue";
import type { InstalledSkill, SkillSource } from "../../lib/types";
import { createAppStore } from "../../store";
import { createLibraryController } from "./controller";

function skill(id: string): InstalledSkill {
  return { id, displayName: id, rootRelpath: id, rootKey: id,
    source: { sourceType: "well_known", sourceKey: id, url: `https://example.com/${id}` },
    installedRevision: null, remoteRevision: null, baselineHash: "base", protectionHash: "base",
    currentHash: "base", localState: "clean", updateState: "available", updateCheckedAt: null,
    createdAt: 1, updatedAt: 1, lastError: null };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function staged(source: SkillSource) {
  return { root: "D:/isolated/staged", relativeRoot: "", revision: "rev", digest: null, source,
    dispose: () => {}, [Symbol.dispose]: () => {} };
}

async function withLibrary(run: (fixture: {
  store: ReturnType<typeof createAppStore>;
  controller: ReturnType<typeof createLibraryController>;
  records: Map<string, InstalledSkill>;
  notices: { tone: string; message: string; details?: readonly string[] }[];
  nextTerminal(): Promise<void>;
}) => Promise<void>) {
  const original = {
    skills: StoreNative.skills, skill: StoreNative.skill, local: StoreNative.updateSkillLocalState,
    recordCheck: StoreNative.updateUpdateCheck, summary: FsNative.contentSummary,
    validate: LibraryNative.validateUpdate, commit: LibraryNative.commitUpdate, delete: LibraryNative.deleteSkill,
    canonicalize: SourcesNative.canonicalize, download: SourcesNative.download,
  };
  const records = new Map(["one", "two"].map((id) => [id, skill(id)]));
  const notices: { tone: string; message: string; details?: readonly string[] }[] = [];
  let terminal = deferred();
  StoreNative.skills = async () => [...records.values()];
  StoreNative.skill = async (id) => records.get(id) ?? null;
  StoreNative.updateSkillLocalState = async () => { throw new Error("unexpected filesystem inspection"); };
  StoreNative.updateUpdateCheck = async () => true;
  FsNative.contentSummary = async () => ({ hash: "base", fileCount: 1, totalBytes: 1 });
  SourcesNative.canonicalize = async (source) => source;
  SourcesNative.download = async (source) => staged(source);
  LibraryNative.validateUpdate = async (id) => ({ skill: records.get(id)!, source: records.get(id)!.source! });
  LibraryNative.commitUpdate = async (_staged, id) => ({ skill: records.get(id)!, copyFailures: [] });
  LibraryNative.deleteSkill = async (id) => {
    records.delete(id);
    return { id, displayName: id, cleanupWarning: null };
  };
  try {
    const store = createAppStore();
    store.skills.set([...records.values()]);
    store.notify = ({ tone, message, details }) => { notices.push({ tone, message, details }); };
    store.toast = (tone, message) => { notices.push({ tone, message }); };
    const startOperation = store.startOperation;
    store.startOperation = <T>(input: StartOperationInput<T>) => startOperation({
      ...input, onTerminal: (snapshot) => { input.onTerminal?.(snapshot); terminal.resolve(); },
    });
    await run({ store, records, notices, controller: createLibraryController(store),
      nextTerminal: () => { terminal = deferred(); return terminal.promise; } });
  } finally {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    Object.assign(StoreNative, { skills: original.skills, skill: original.skill, updateSkillLocalState: original.local,
      updateUpdateCheck: original.recordCheck });
    Object.assign(LibraryNative, { validateUpdate: original.validate, commitUpdate: original.commit, deleteSkill: original.delete });
    Object.assign(SourcesNative, { canonicalize: original.canonicalize, download: original.download });
    FsNative.contentSummary = original.summary;
  }
}

test("a leading dot keeps the rename dialog open without starting a task", async () => {
  await withLibrary(async ({ store, controller: c }) => {
    const one = store.skills()[0];
    c.openRename(one);
    c.editRename("  .hidden");
    c.submitRename();
    expect(c.renameTarget()?.id).toBe(one.id);
    expect(c.renameError()).toBe(store.text("library.rename.leadingDot"));
    expect(store.downloads.queue().length).toBe(0);
    c.editRename("demo.v2");
    expect(c.renameError()).toBeNull();
  });
});

test("cancelling a running update restores deletion while other Skills remain editable", async () => {
  await withLibrary(async ({ store, controller: c, nextTerminal }) => {
    const started = deferred();
    const download = deferred<ReturnType<typeof staged>>();
    SourcesNative.download = async () => { started.resolve(); return download.promise; };
    const [one, two] = store.skills();
    const finished = nextTerminal();
    c.requestUpdate(one);
    c.requestUpdate(one);
    expect(store.downloads.queue().length).toBe(1);
    await started.promise;
    c.toggleSelecting();
    c.toggleAll(true);
    c.requestDelete(c.selected().map((item) => item.id));
    expect(c.deleteOpen()).toBe(false);
    c.toggleSelecting();
    c.openRename(two);
    expect(c.renameTarget()?.id).toBe(two.id);
    c.closeRename();
    store.cancelOperation(store.downloads.queue()[0].id);
    download.resolve(staged(one.source!));
    await finished;
    c.requestDelete([one.id]);
    expect(c.deleteOpen()).toBe(true);
    c.confirmDelete();
    expect(c.busy()).toBe(true);
    store.cancelOperation(store.downloads.queue()[0].id);
    expect(c.busy()).toBe(false);
  });
});

test("a failed update leaves its Skill editable and allows another update attempt", async () => {
  await withLibrary(async ({ store, controller: c, nextTerminal }) => {
    SourcesNative.download = async () => { throw appError("IO", "locked"); };
    const one = store.skills()[0];
    const finished = nextTerminal();
    c.requestUpdate(one);
    await finished;
    c.openRename(one);
    expect(c.renameTarget()?.id).toBe(one.id);
    c.closeRename();
    c.requestDelete([one.id]);
    expect(c.deleteOpen()).toBe(true);
    c.closeDelete();
    c.requestUpdate(one);
    expect(c.skillBusy(one.id)).toBe(true);
    store.cancelOperation(store.downloads.queue().find((operation) => operation.state === "queued")!.id);
    expect(c.skillBusy(one.id)).toBe(false);
  });
});

test("mixed deletion checks each authorization and preserves partial results across cancellation", async () => {
  await withLibrary(async ({ store, records, controller: c, notices, nextTerminal }) => {
    records.set("one", { ...records.get("one")!, localState: "modified" });
    for (const id of ["three", "four", "five"]) records.set(id, skill(id));
    store.skills.set([...records.values()]);
    const refreshed = deferred();
    effect(() => {
      if (store.skills().some((item) => item.id === "two" && item.localState === "modified")) refreshed.resolve();
    });
    const calls: [string, boolean][] = [];
    LibraryNative.deleteSkill = async (id, confirm, taskId) => {
      calls.push([id, confirm]);
      if (id === "two" && !confirm) {
        records.set(id, { ...records.get(id)!, localState: "modified" });
        throw appError("LOCAL_MODIFIED", "local changes require confirmation");
      }
      if (id === "four") {
        store.cancelOperation(taskId);
        throw appError("CANCELLED", "cancelled");
      }
      records.delete(id);
      return { id, displayName: id, cleanupWarning: id === "one" ? "/library/.backup" : null };
    };
    const finished = nextTerminal();
    c.requestDelete([...records.keys()]);
    c.confirmDelete();
    await finished;
    await refreshed.promise;
    expect(calls).toEqual([["one", true], ["two", false], ["three", false], ["four", false]]);
    expect(notices.length).toBe(1);
    expect(notices[0].tone).toBe("warning");
    expect(notices[0].message).toBe(`已删除 2 个，1 个失败 · 已取消 · ${store.text("notification.cleanupFailures")}`);
    expect(notices[0].details?.length).toBe(5);
    expect(notices[0].details?.some((detail) => detail.includes("/library/.backup"))).toBe(true);
    expect(notices[0].details?.some((detail) => detail.includes("two") && detail.includes(store.text("error.local_modified")))).toBe(true);
    expect(store.skills().find((item) => item.id === "two")?.localState).toBe("modified");
    const retry = nextTerminal();
    c.requestDelete(["two"]);
    c.confirmDelete();
    await retry;
    expect(calls[calls.length - 1]).toEqual(["two", true]);
  });
});

test("update checks report queued cancellation, completion and partial cancellation with failures", async () => {
  await withLibrary(async ({ store, records, controller: c, notices, nextTerminal }) => {
    const cancelled = nextTerminal();
    c.checkAll();
    store.cancelOperation(store.downloads.queue()[0].id);
    await cancelled;
    expect(notices).toEqual([{ tone: "info", message: "已取消" }]);
    notices.length = 0;
    const finished = nextTerminal();
    c.checkAll();
    await finished;
    await store.refreshSkills();
    expect(notices).toEqual([{ tone: "success", message: "全部已是最新" }]);
    notices.length = 0;
    records.set("three", skill("three"));
    store.skills.set([...records.values()]);
    let taskId = "";
    SourcesNative.download = async (source, id) => {
      taskId = id;
      if (source.sourceKey === "two") throw appError("NETWORK", "offline");
      return staged(source);
    };
    StoreNative.updateUpdateCheck = async (_id, _expected, _revision, state) => {
      if (state === "check_failed") store.cancelOperation(taskId);
      return true;
    };
    const partial = nextTerminal();
    c.checkAll();
    await partial;
    expect(notices.length).toBe(1);
    expect(notices[0].tone).toBe("warning");
    expect(notices[0].message).toBe("已检查 1 个，0 个有更新，1 个失败 · 已取消");
    expect(notices[0].details?.length).toBe(3);
    expect(notices[0].details?.[0].includes("two")).toBe(true);
  });
});

test("partial deletion reports the preserved original backup path", async () => {
  await withLibrary(async ({ controller: c, notices, nextTerminal, store }) => {
    const path = "C:/应用数据/recovery/delete-one";
    LibraryNative.deleteSkill = async (id) => {
      if (id === "two") throw appError("INTERNAL", "rollback failed", { details: { reason: "library_rollback_failed", backupPath: path } });
      return { id, displayName: id, cleanupWarning: null };
    };
    const finished = nextTerminal();
    c.requestDelete(["one", "two"]);
    c.confirmDelete();
    await finished;
    expect(notices.length).toBe(1);
    expect(notices[0].tone).toBe("warning");
    expect(notices[0].message).toBe("已删除 1 个，1 个失败");
    expect(notices[0].details?.length).toBe(2);
    expect(notices[0].details?.[0]).toBe(`two · two · ${store.text("error.library_rollback_failed", { path })}`);
  });
});
