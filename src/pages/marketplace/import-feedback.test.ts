import { expect, test } from "nsh/test";
import { appError } from "../../lib/errors";
import type { LocalImportItem } from "../../lib/types";
import { createAppStore } from "../../store";
import { reportImport } from "./import-feedback";

function imported(name: string): LocalImportItem {
  return {
    candidate_id: name, name, path: `D:/source/${name}`, status: "added", error: null,
    skill: {
      id: name, displayName: name, rootRelpath: `${name}-2`, rootKey: `${name}-2`,
      source: null, installedRevision: null, remoteRevision: null,
      baselineHash: "base", protectionHash: "base", currentHash: "base",
      localState: "clean", updateState: "unknown", updateCheckedAt: null,
      createdAt: 1, updatedAt: 1, lastError: null,
    },
  };
}

test("one renamed import emits one four-second toast with both directory names", () => {
  const store = createAppStore();
  const calls: { tone: string; message: string; duration?: number }[] = [];
  store.toast = (tone, message, duration) => { calls.push({ tone, message, duration }); };
  store.notify = () => { throw new Error("unexpected notification"); };
  const item = { ...imported("demo"), unmanaged_copy: "demo" };
  reportImport({ items: [item] }, store, "import_url");
  expect(calls).toEqual([{
    tone: "info", duration: 4000,
    message: store.text("install.unmanagedCopy", { copy: "demo", installed: "demo-2" }),
  }]);
});

test("mixed imports aggregate every failure, copy path and rename into one independent snapshot", () => {
  const store = createAppStore();
  store.toast = () => { throw new Error("unexpected toast"); };
  const copy = { ...imported("copy"), copy_failures: [{ path: "D:/Agent/copy", message: "internal" }] };
  const renamed = { ...imported("renamed"), unmanaged_copy: "renamed" };
  const failures: LocalImportItem[] = [1, 2, 3, 4].map((index) => ({
    ...imported(`failed-${index}`), status: "failed", skill: null,
    error: appError("NETWORK", "internal"),
  }));
  const items = [renamed, copy, ...failures];
  reportImport({ items }, store, "import_local");
  const notices = store.notifications();
  expect(notices.length).toBe(1);
  expect(notices[0].tone).toBe("warning");
  expect(notices[0].importItems?.length).toBe(6);
  expect(notices[0].importItems?.map((item) => item.candidate_id)).toEqual([
    "copy", "failed-1", "failed-2", "failed-3", "failed-4", "renamed",
  ]);
  expect(notices[0].message.includes(store.text("notification.copyFailures", { count: 1 }))).toBe(true);
  for (const item of failures) {
    expect(notices[0].importItems?.some((entry) => entry.name === item.name && entry.error === item.error)).toBe(true);
  }
  expect(notices[0].importItems?.[0].copy_failures?.[0].path).toBe("D:/Agent/copy");
  expect(notices[0].importItems?.[5].skill?.rootRelpath).toBe("renamed-2");
  items.length = 0;
  reportImport({ items: [imported("later")] }, store, "import_url");
  expect(store.notifications().length).toBe(2);
  expect(notices[0].importItems?.length).toBe(6);
});

test("successful imports publish one info notification with complete result items", () => {
  const store = createAppStore();
  store.toast = () => { throw new Error("unexpected toast"); };
  const items = [imported("first"), { ...imported("second"), status: "existing" as const }];
  reportImport({ items }, store, "import_local");
  const notices = store.notifications();
  expect(notices.length).toBe(1);
  expect(notices[0].tone).toBe("info");
  expect(notices[0].importItems).toEqual(items);
  expect(notices[0].details).toBeUndefined();
  items.reverse();
  expect(notices[0].importItems?.[0].name).toBe("first");
});

test("a single successful import identifies its Skill in the notification title", () => {
  const store = createAppStore();
  reportImport({ items: [imported("demo")] }, store, "import_url");
  expect(store.notifications()[0].title).toBe(`${store.text("operation.kind.import_url")} · demo`);
});

test("all failed imports publish one error notification", () => {
  const store = createAppStore();
  const items: LocalImportItem[] = ["one", "two"].map((name) => ({
    ...imported(name), status: "failed", skill: null, error: appError("NETWORK", "internal"),
  }));
  reportImport({ items }, store, "import_url");
  expect(store.notifications().length).toBe(1);
  expect(store.notifications()[0].tone).toBe("error");
  expect(store.notifications()[0].importItems).toEqual(items);
});

test("partly cancelled imports retain completed and cancelled items in one notification", () => {
  const store = createAppStore();
  store.toast = () => { throw new Error("unexpected toast"); };
  const cancelled: LocalImportItem = { ...imported("cancelled"), status: "cancelled", skill: null, error: null };
  reportImport({ items: [imported("done"), cancelled] }, store, "import_local");
  expect(store.notifications().length).toBe(1);
  expect(store.notifications()[0].tone).toBe("warning");
  expect(store.notifications()[0].importItems?.map((item) => item.status)).toEqual(["cancelled", "added"]);
});

test("all cancelled imports only emit a cancellation toast", () => {
  const store = createAppStore();
  const messages: string[] = [];
  store.toast = (_tone, message) => { messages.push(message); };
  const items: LocalImportItem[] = ["one", "two"].map((name) => ({
    ...imported(name), status: "cancelled", skill: null, error: null,
  }));
  reportImport({ items }, store, "import_url");
  expect(store.notifications().length).toBe(0);
  expect(messages).toEqual([store.text("common.cancelled")]);
});
