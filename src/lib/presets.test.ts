import { expect, test } from "nsh/test";
import { pathKey } from "./paths";
import type { DeployScope, InstalledSkill, Preset } from "./types";
import {
  filterPresetSkills,
  isPresetEnabledForTarget,
  presetCoverage,
  presetMemberSkills,
  type PresetTargetRef,
} from "./presets";

function skill(id: string, name = id): InstalledSkill {
  return {
    id,
    display_name: name,
    root_relpath: name,
    root_key: name,
    source: null,
    installed_revision: null,
    remote_revision: null,
    baseline_hash: null,
    current_hash: null,
    local_state: "clean",
    update_state: "unknown",
    update_checked_at: null,
    created_at: 1,
    updated_at: 1,
    last_error: null,
  };
}

function preset(overrides: Partial<Preset> = {}): Preset {
  return {
    id: "p1",
    name: "Daily",
    skill_ids: ["one", "two"],
    enabled_targets: [],
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function enabledTarget(
  scope: DeployScope,
  rootPath: string,
  ...agentKeys: string[]
) {
  return {
    id: "t1",
    scope,
    root_path: rootPath,
    project_root: scope === "project" ? "/work/app" : null,
    agent_keys: agentKeys,
  };
}

function target(
  agentKey: string,
  rootPath: string,
  scope: DeployScope = "global",
): PresetTargetRef {
  return { agentKey, scope, rootKey: pathKey(rootPath) };
}

test("members follow the Preset order and skip Skills gone from the library", () => {
  const members = presetMemberSkills(preset(), [skill("two"), skill("one")]);
  expect(members.map((item) => item.id)).toEqual(["one", "two"]);
  expect(
    presetMemberSkills(preset({ skill_ids: ["one", "gone"] }), [skill("one")]).map(
      (item) => item.id,
    ),
  ).toEqual(["one"]);
});

test("search matches names, paths and descriptions", () => {
  const skills = [skill("one", "Alpha"), skill("two", "Beta")];
  expect(
    filterPresetSkills(skills, " alpha ").map((item) => item.id),
  ).toEqual(["one"]);
  expect(
    filterPresetSkills(skills, "described", { two: "A described skill" }).map(
      (item) => item.id,
    ),
  ).toEqual(["two"]);
  expect(filterPresetSkills(skills, "")).toHaveLength(2);
});

test("an enabled Target turns the Preset on for each of its Agents in that scope and root", () => {
  const shared = preset({
    enabled_targets: [enabledTarget("global", "/home/skills", "claude", "codex")],
  });
  expect(isPresetEnabledForTarget(shared, target("claude", "/home/skills"))).toBe(true);
  expect(isPresetEnabledForTarget(shared, target("codex", "/home/skills"))).toBe(true);
  expect(isPresetEnabledForTarget(shared, target("other", "/home/skills"))).toBe(false);
  expect(isPresetEnabledForTarget(shared, target("claude", "/elsewhere/skills"))).toBe(false);
  expect(
    isPresetEnabledForTarget(shared, target("claude", "/work/app/.claude/skills", "project")),
  ).toBe(false);
  expect(isPresetEnabledForTarget(preset(), target("claude", "/home/skills"))).toBe(false);

  const project = preset({
    enabled_targets: [
      enabledTarget("project", "/work/app/.claude/skills", "claude"),
    ],
  });
  expect(
    isPresetEnabledForTarget(
      project,
      target("claude", "/work/app/.claude/skills", "project"),
    ),
  ).toBe(true);
  expect(
    isPresetEnabledForTarget(project, target("claude", "/home/skills", "global")),
  ).toBe(false);
});

test("coverage names the enabled Presets containing one Skill for the current Target", () => {
  const presets = [
    preset({
      id: "p1",
      name: "Daily",
      enabled_targets: [enabledTarget("global", "/home/skills", "claude")],
    }),
    preset({
      id: "p2",
      name: "Work",
      skill_ids: ["one"],
      enabled_targets: [enabledTarget("global", "/home/skills", "claude")],
    }),
    preset({ id: "p3", name: "Off" }),
  ];
  expect(presetCoverage(presets, target("claude", "/home/skills"), "one")).toEqual([
    "Daily",
    "Work",
  ]);
  expect(presetCoverage(presets, target("claude", "/home/skills"), "two")).toEqual(["Daily"]);
  expect(presetCoverage(presets, target("claude", "/home/skills"), "three")).toEqual([]);
  expect(
    presetCoverage(
      presets,
      target("claude", "/work/app/.claude/skills", "project"),
      "one",
    ),
  ).toEqual([]);
});
