import { expect, test } from "nsh/test";
import type { InstalledSkill, Preset } from "./types";
import {
  filterPresetSkills,
  presetCoverage,
  presetEnabledForAgent,
  presetMemberSkills,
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

function enabledTarget(...agentKeys: string[]) {
  return {
    id: "t1",
    scope: "global" as const,
    root_path: "/home/skills",
    project_path: null,
    agent_keys: agentKeys,
  };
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

test("an enabled Target turns the Preset on for each of its Agents", () => {
  const shared = preset({ enabled_targets: [enabledTarget("claude", "codex")] });
  expect(presetEnabledForAgent(shared, "claude")).toBe(true);
  expect(presetEnabledForAgent(shared, "codex")).toBe(true);
  expect(presetEnabledForAgent(shared, "other")).toBe(false);
  expect(presetEnabledForAgent(preset(), "claude")).toBe(false);
});

test("coverage names the enabled Presets containing one Skill", () => {
  const presets = [
    preset({ id: "p1", name: "Daily", enabled_targets: [enabledTarget("claude")] }),
    preset({
      id: "p2",
      name: "Work",
      skill_ids: ["one"],
      enabled_targets: [enabledTarget("claude")],
    }),
    preset({ id: "p3", name: "Off" }),
  ];
  expect(presetCoverage(presets, "claude", "one")).toEqual(["Daily", "Work"]);
  expect(presetCoverage(presets, "claude", "three")).toEqual([]);
});
