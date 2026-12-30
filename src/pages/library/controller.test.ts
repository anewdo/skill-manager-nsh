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

function setup() {
  const queue = createOperationQueue({ cancelTask: () => {} });
  const pending = computed(() => pendingOperations(Object.values(queue.operations())));
  const store = {
    text: translate("zh_cn"), skills: signal([skill("one"), skill("two")]),
    deployments: signal({}), updatingSkillIds: computed(() => updatingSkillIds(pending())),
    downloads: { queue: pending }, notify: () => {}, errorText: () => "error",
    startOperation: <T>(input: StartOperationInput<T>) => {
      // 只替换文件与原生执行，保留真实控制器、入队状态、锁和终态回调。
      return queue.start({ ...input, run: async () => null });
    },
  } as unknown as AppStore;
  return { queue, store, controller: createLibraryController(store) };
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
