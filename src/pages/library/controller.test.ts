import { computed, signal } from "nsh";
import { expect, test } from "nsh/test";
import { translate } from "../../i18n";
import { appError, describeError } from "../../lib/errors";
import { createOperationQueue, pendingOperations, updatingSkillIds, type OperationQueue, type StartOperationInput } from "../../lib/queue";
import type { InstalledSkill } from "../../lib/types";
import type { AppStore } from "../../store";
import { createLibraryController } from "./controller";

function skill(id: string): InstalledSkill {
  return { id, displayName: id, rootRelpath: id, rootKey: id,
    source: { sourceType: "github", sourceKey: `github:owner/repo/${id}`,
      repository: "owner/repo", subpath: id, url: "https://github.com/owner/repo.git" },
    installedRevision: null, remoteRevision: null, baselineHash: null, protectionHash: null,
    currentHash: null, localState: "clean", updateState: "available", updateCheckedAt: null,
    createdAt: 1, updatedAt: 1, lastError: null };
}

function setup(run: () => Promise<unknown> = () => new Promise(() => {})) {
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const queue = createOperationQueue({ cancelTask: () => {}, onTerminal: () => finish() });
  const pending = computed(() => pendingOperations(Object.values(queue.operations())));
  const notices: { tone: string; message: string }[] = [];
  const store = {
    text: translate("zh_cn"), skills: signal([skill("one"), skill("two")]),
    deployments: signal({}), updatingSkillIds: computed(() => updatingSkillIds(pending())),
    downloads: { queue: pending },
    notify: (tone: string, message: string) => notices.push({ tone, message }),
    errorText: () => "error", refreshSkills: async () => {},
    startOperation: <T>(input: StartOperationInput<T>) => {
      // 只替换文件与原生执行，保留真实控制器、入队状态、锁和终态回调。
      return queue.start({ ...input, run: async () => { start(); return await run() as T; } });
    },
  } as unknown as AppStore;
  return { queue, store, notices, started, finished, controller: createLibraryController(store) };
}

function cancelPending(queue: OperationQueue): void {
  for (const operation of pendingOperations(Object.values(queue.operations()))) queue.cancel(operation.id);
}
test("cancelling a running update restores deletion while other Skills remain editable", async () => {
  let reject!: (error: unknown) => void;
  const pending = new Promise<never>((_resolve, fail) => { reject = fail; });
  const { queue, store, started, finished, controller: c } = setup(() => pending);
  const [one, two] = store.skills();
  c.requestUpdate(one);
  c.requestUpdate(one);
  expect(pendingOperations(Object.values(queue.operations())).length).toBe(1);
  await started;
  c.toggleSelecting();
  c.toggleAll(true);
  c.requestDelete(c.selected().map((item) => item.id));
  expect(c.deleteOpen()).toBe(false);
  c.toggleSelecting();
  c.openRename(two);
  expect(c.renameTarget()?.id).toBe(two.id);
  c.closeRename();

  cancelPending(queue);
  reject({ code: "CANCELLED", message: "cancelled", retryable: false });
  await finished;
  c.requestDelete([one.id]);
  expect(c.deleteOpen()).toBe(true);
  c.confirmDelete();
  expect(c.busy()).toBe(true);
  cancelPending(queue);
  expect(c.busy()).toBe(false);
});

test("a failed update leaves its Skill editable and allows another update attempt", async () => {
  const { queue, store, finished, controller: c } = setup(async () => {
    throw { code: "IO", message: "locked", retryable: false };
  });
  const one = store.skills()[0];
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
  cancelPending(queue);
  expect(c.skillBusy(one.id)).toBe(false);
});
test("partial check cancellation reports progress and deletion preserves failures and cleanup warnings", async () => {
  const error = { code: "IO", message: "locked", retryable: false };
  const checking = setup(async () => ({ checked: [{ id: "one", update_state: "up_to_date" }],
    failed: [{ id: "two", error }], cancelled: true }));
  checking.controller.checkAll();
  await checking.finished;
  expect(checking.notices).toEqual([{ tone: "warning", message: "已检查 1 个，0 个有更新，1 个失败 · 已取消" }]);
  expect(checking.controller.checking()).toBe(false);
  checking.controller.checkAll();
  expect(checking.controller.checking()).toBe(true);
  cancelPending(checking.queue);

  const deleting = setup(async () => ({ deleted: [{ id: "one", cleanupWarning: "/library/.backup" }],
    failed: [{ id: "two", error }], cancelled: true }));
  deleting.controller.requestDelete(["one", "two"]);
  deleting.controller.confirmDelete();
  await deleting.finished;
  expect(deleting.notices).toEqual([
    { tone: "warning", message: "已删除 1 个，1 个失败 · 已取消" },
    { tone: "warning", message: "部分残留文件未能清理：/library/.backup" },
  ]);
  deleting.controller.openRename(deleting.store.skills()[1]);
  expect(deleting.controller.renameTarget()?.id).toBe("two");
  deleting.controller.closeRename();
});

test("checks cancelled before starting have no success feedback while completed checks do", async () => {
  const cancelled = setup();
  cancelled.controller.checkAll();
  cancelled.controller.requestDelete(["one"]);
  expect(cancelled.controller.deleteOpen()).toBe(true);
  cancelled.controller.closeDelete();
  cancelPending(cancelled.queue);
  await cancelled.finished;
  expect(cancelled.notices).toEqual([{ tone: "info", message: "已取消" }]);
  const complete = setup(async () => ({ checked: [{ id: "one", update_state: "up_to_date" }], failed: [], cancelled: false }));
  complete.controller.checkAll();
  await complete.finished;
  expect(complete.notices).toEqual([{ tone: "success", message: "全部已是最新" }]);
});

test("partial deletion reports the preserved original backup path", async () => {
  const path = "C:/应用数据/recovery/delete-one";
  const error = appError("INTERNAL", "rollback failed", {
    details: { reason: "library_rollback_failed", backupPath: path },
  });
  const deleting = setup(async () => ({
    deleted: [{ id: "one" }], failed: [{ id: "two", error }], cancelled: false,
  }));
  deleting.store.errorText = (failure) => describeError(failure, deleting.store.text);
  deleting.controller.requestDelete(["one", "two"]);
  deleting.controller.confirmDelete();
  await deleting.finished;
  expect(deleting.notices).toEqual([
    { tone: "warning", message: "已删除 1 个，1 个失败" },
    { tone: "warning", message: deleting.store.text("error.library_rollback_failed", { path }) },
  ]);
});
