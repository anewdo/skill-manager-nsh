import { join } from "path";
import { expect, test } from "nsh/test";
import { localStateFromBaseline, planMissingSkills, skillRootPath } from "./library";
import type { InstalledSkill, PathInfo } from "./types";

function skill(id: string, localState: InstalledSkill["local_state"]): InstalledSkill {
  return {
    id,
    display_name: id,
    root_relpath: id,
    root_key: id,
    source: null,
    installed_revision: null,
    remote_revision: null,
    baseline_hash: "hash",
    current_hash: "hash",
    local_state: localState,
    update_state: "unknown",
    update_checked_at: null,
    created_at: 1,
    updated_at: 1,
    last_error: null,
  };
}

function pathInfo(overrides: Partial<PathInfo> = {}): PathInfo {
  return {
    exists: false,
    is_link: false,
    is_dir: false,
    is_file: false,
    size: null,
    link_target: null,
    canonical: null,
    dangling: false,
    target_exists: false,
    target_is_dir: false,
    target_is_file: false,
    target_size: null,
    target_error: null,
    error: null,
    link_error: null,
    canonical_error: null,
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
    pathInfo({ exists: true, is_dir: true }),
  ]);
  expect(plan.skills.map((item) => item.local_state)).toEqual(["missing", "missing", "clean"]);
  expect(plan.updates).toEqual([{ id: "gone", currentHash: "hash" }]);

  const unreadable = planMissingSkills([skill("one", "clean")], [pathInfo({ error: "denied" })]);
  expect(unreadable.skills[0].local_state).toBe("clean");
  expect(unreadable.updates).toEqual([]);

  expect(localStateFromBaseline(null, "hash")).toBe("unknown");
  expect(localStateFromBaseline("hash", "hash")).toBe("clean");
  expect(localStateFromBaseline("hash", "changed")).toBe("modified");
});
