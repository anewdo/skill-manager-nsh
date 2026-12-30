import { join } from "path";
import { expect, test } from "nsh/test";
import { localStateFromBaseline, planMissingSkills, skillRootPath } from "./library";
import type { InstalledSkill, PathInfo } from "./types";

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
    size: null,
    linkTarget: null,
    canonical: null,
    dangling: false,
    targetExists: false,
    targetIsDir: false,
    targetIsFile: false,
    targetSize: null,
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
  expect(plan.updates).toEqual([{ id: "gone", currentHash: "hash" }]);

  const unreadable = planMissingSkills([skill("one", "clean")], [pathInfo({ error: "denied" })]);
  expect(unreadable.skills[0].localState).toBe("clean");
  expect(unreadable.updates).toEqual([]);

  expect(localStateFromBaseline(null, "hash")).toBe("unknown");
  expect(localStateFromBaseline("hash", "hash")).toBe("clean");
  expect(localStateFromBaseline("hash", "changed")).toBe("modified");
});
