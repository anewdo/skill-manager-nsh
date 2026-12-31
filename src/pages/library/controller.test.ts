import { computed, signal } from "nsh";
import { expect, test } from "nsh/test";
import { translate } from "../../i18n";
import { createOperationQueue, pendingOperations, updatingSkillIds, type StartOperationInput } from "../../lib/queue";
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
      return queue.start({ ...input, run: async () => await run() as T });
    },
  } as unknown as AppStore;
  return { queue, store, notices, finished, controller: createLibraryController(store) };
}


test("updating A blocks a selected batch containing A while B can be renamed and cancellation restores A", () => {
  const { queue, store, controller: c } = setup();
  const [one, two] = store.skills();
  c.requestUpdate(one);
  c.toggleSelecting();
  c.toggleAll(true);
  expect(c.selectedBusy()).toBe(true);
  c.requestDelete(c.selected().map((item) => item.id));
  expect(c.deleteOpen()).toBe(false);
  expect(Object.values(queue.operations()).map((item) => item.kind)).toEqual(["apply_update"]);
  c.toggleSelecting();
  expect(c.skillBusy(two.id)).toBe(false);
  c.openRename(two);
  c.editRename("two-renamed");
  c.submitRename();
  expect(Object.values(queue.operations()).map((item) => item.kind)).toEqual(["apply_update", "rename"]);
  for (const item of Object.values(queue.operations())) queue.cancel(item.id);
  expect(c.skillBusy(one.id)).toBe(false);
  c.requestDelete([one.id]);
  expect(c.deleteOpen()).toBe(true);
  c.confirmDelete();
  const deletion = Object.values(queue.operations()).find((item) => item.kind === "delete");
  expect(deletion?.state).toBe("queued");
  if (deletion !== undefined) queue.cancel(deletion.id);
});

test("actual updates mark their Skill immediately and update checks do not lock the library", () => {
  const { queue, store, controller: c } = setup();
  const [one, two] = store.skills();
  c.requestUpdate(one);
  const update = Object.values(queue.operations())[0];
  expect(update.updatingSkillIds).toEqual([one.id]);
  expect(update.deploymentAgentKeys).toBeUndefined();
  expect(c.skillBusy(one.id)).toBe(true);
  expect(c.skillBusy(two.id)).toBe(false);
  c.requestUpdate(one);
  expect(Object.values(queue.operations()).length).toBe(1);
  for (const item of Object.values(queue.operations())) queue.cancel(item.id);
  const check = queue.start({ kind: "check_updates", run: async () => {} });
  expect(c.busy()).toBe(false);
  expect(c.skillBusy(one.id)).toBe(false);
  c.requestDelete([one.id]);
  expect(c.deleteOpen()).toBe(true);
  queue.cancel(check);
});

test("partial check cancellation reports progress and deletion preserves failures and cleanup warnings", async () => {
  const error = { code: "IO", message: "locked", retryable: false };
  const checking = setup(async () => ({ checked: [{ id: "one", update_state: "up_to_date" }],
    failed: [{ id: "two", error }], cancelled: true }));
  checking.controller.checkAll();
  await checking.finished;
  expect(checking.notices).toEqual([{ tone: "warning", message: "已检查 1 个，0 个有更新，1 个失败 · 已取消" }]);
  expect(checking.controller.checking()).toBe(false);

  const deleting = setup(async () => ({ deleted: [{ id: "one", cleanupWarning: "/library/.backup" }],
    failed: [{ id: "two", error }], cancelled: true }));
  deleting.controller.requestDelete(["one", "two"]);
  deleting.controller.confirmDelete();
  await deleting.finished;
  expect(deleting.notices).toEqual([
    { tone: "warning", message: "已删除 1 个，1 个失败 · 已取消" },
    { tone: "warning", message: "部分残留文件未能清理：/library/.backup" },
  ]);
});

test("checks cancelled before starting have no success feedback while completed checks do", async () => {
  const cancelled = setup();
  cancelled.controller.checkAll();
  for (const operation of Object.values(cancelled.queue.operations())) cancelled.queue.cancel(operation.id);
  await cancelled.finished;
  expect(cancelled.notices).toEqual([{ tone: "info", message: "已取消" }]);
  const complete = setup(async () => ({ checked: [{ id: "one", update_state: "up_to_date" }], failed: [], cancelled: false }));
  complete.controller.checkAll();
  await complete.finished;
  expect(complete.notices).toEqual([{ tone: "success", message: "全部已是最新" }]);
});
