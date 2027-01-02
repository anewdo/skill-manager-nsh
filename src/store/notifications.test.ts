import { expect, test } from "nsh/test";
import { createNotifications } from "./notifications";

test("notifications remain newest first and update retry failures in their original position", () => {
  const notifications = createNotifications();
  const first = notifications.push({ tone: "error", title: "first", message: "offline" });
  const createdAt = notifications.list()[0].createdAt;
  const second = notifications.push({ tone: "warning", title: "second", message: "cleanup", details: ["/leftover"] });
  notifications.setRetrying(first, true);
  expect(notifications.retrying().has(first)).toBe(true);
  notifications.update(first, { tone: "error", title: "first", message: "failed again" });
  notifications.setRetrying(first, false);
  expect(notifications.list().map((entry) => entry.id)).toEqual([second, first]);
  expect(notifications.list()[1].createdAt).toBe(createdAt);
  expect(notifications.list()[1].message).toBe("failed again");
  expect(notifications.retrying().size).toBe(0);
  notifications.dismiss(second);
  expect(notifications.list().map((entry) => entry.id)).toEqual([first]);
  notifications.clear();
  expect(notifications.list()).toEqual([]);
});

test("later batches cannot restore a dismissed or cleared notification", () => {
  const notifications = createNotifications();
  const input = { tone: "info" as const, title: "Updates", message: "2" };
  const id = notifications.push(input);
  const other = notifications.push({ tone: "info", title: "Import", message: "done" });
  notifications.dismiss(id);
  notifications.update(id, { ...input, message: "5" });
  expect(notifications.list().map((entry) => entry.id)).toEqual([other]);

  const next = notifications.push(input);
  notifications.clear();
  notifications.update(next, { ...input, message: "7" });
  expect(notifications.list()).toEqual([]);
});
