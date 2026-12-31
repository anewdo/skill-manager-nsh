import { join } from "path";
import { expect, test } from "nsh/test";
import { LibraryNative } from "skills-manager-nsh-native";
import { deleteSkills, localStateFromBaseline, planMissingSkills, skillRootPath } from "./library";
import type { InstalledSkill, OperationTaskContext, PathInfo } from "./types";

function skill(id: string, localState: InstalledSkill["localState"]): InstalledSkill {
  return {
    id,
    displayName: id,
    rootRelpath: id,
    rootKey: id,
    source: null,
    installedRevision: null,
    remoteRevision: null,
    baselineHash: "hash",
    protectionHash: null,
    currentHash: "hash",
    localState: localState,
    updateState: "unknown",
    updateCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastError: null,
  };
}

function pathInfo(overrides: Partial<PathInfo> = {}): PathInfo {
  return {
    exists: false,
    isLink: false,
    isDir: false,
    isFile: false,
    linkTarget: null,
    canonical: null,
    dangling: false,
    targetExists: false,
    targetIsDir: false,
    targetError: null,
    error: null,
    linkError: null,
    canonicalError: null,
    ...overrides,
  };
}

test("resolves Skill paths inside the library root and rejects unsafe relative paths", () => {
  expect(skillRootPath("/data", "@owner/repo/demo")).toBe(
    join("/data", "skills", "@owner", "repo", "demo"),
  );
  expect(skillRootPath("/data", "demo")).toBe(join("/data", "skills", "demo"));
  for (const path of ["", ".", "..", "../escape", "a/../../escape", "a/./b", "/absolute"]) {
    expect(() => skillRootPath("/data", path)).toThrow();
  }
});

test("plans missing Skills and derives local state from the baseline", () => {
  const records = [skill("gone", "clean"), skill("already", "missing"), skill("present", "clean")];
  const plan = planMissingSkills(records, [
    pathInfo(),
    pathInfo(),
    pathInfo({ exists: true, isDir: true }),
  ]);
  expect(plan.skills.map((item) => item.localState)).toEqual(["missing", "missing", "clean"]);
  expect(plan.updates).toEqual([{ id: "gone", currentHash: "hash", state: "missing" }]);

  const unreadable = planMissingSkills([skill("one", "clean")], [pathInfo({ error: "denied" })]);
  expect(unreadable.skills[0].localState).toBe("clean");
  expect(unreadable.updates).toEqual([]);

  const restored = planMissingSkills([skill("restored", "missing")], [pathInfo({ exists: true, isDir: true })]);
  expect(restored.skills[0].localState).toBe("unknown");
  expect(restored.skills[0].currentHash).toBeNull();
  expect(restored.updates).toEqual([{ id: "restored", currentHash: null, state: "unknown" }]);

  expect(localStateFromBaseline(null, "hash")).toBe("unknown");
  expect(localStateFromBaseline("hash", "hash")).toBe("clean");
  expect(localStateFromBaseline("hash", "changed")).toBe("modified");
});

test("deletion keeps committed results, failures and cleanup warnings when later cancelled", async () => {
  const original = LibraryNative.deleteSkill;
  const calls: string[] = [];
  let cancelled = false;
  const context: OperationTaskContext = { id: "test", onEvent: () => {}, isCancelRequested: () => cancelled };
  LibraryNative.deleteSkill = async (id) => {
    calls.push(id);
    if (id === "two") {
      cancelled = true;
      throw { code: "IO", message: "locked", retryable: false };
    }
    return { id, displayName: id, cleanupWarning: "/library/.backup" };
  };
  try {
    const report = await deleteSkills([skill("one", "clean"), skill("two", "clean"), skill("three", "clean")], context);
    expect(report.deleted).toEqual([{ id: "one", displayName: "one", cleanupWarning: "/library/.backup" }]);
    expect(report.failed.map((failure) => failure.id)).toEqual(["two"]);
    expect(report.cancelled).toBe(true);
    expect(calls).toEqual(["one", "two"]);
    calls.length = 0;
    await expect(deleteSkills([skill("one", "clean")], context)).rejects.toMatchObject({ code: "CANCELLED" });
    expect(calls).toEqual([]);
    cancelled = false;
    const complete = await deleteSkills([skill("one", "clean")], context);
    expect(complete.deleted.length).toBe(1);
    expect(complete.failed).toEqual([]);
    expect(complete.cancelled).toBe(false);
  } finally {
    LibraryNative.deleteSkill = original;
  }
});
