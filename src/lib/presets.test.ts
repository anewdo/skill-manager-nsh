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
    displayName: name,
    rootRelpath: name,
    rootKey: name,
    source: null,
    installedRevision: null,
    remoteRevision: null,
    baselineHash: null,
    currentHash: null,
    localState: "clean",
    updateState: "unknown",
    updateCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastError: null,
  };
}

function preset(overrides: Partial<Preset> = {}): Preset {
  return {
    id: "p1",
    name: "Daily",
    skillIds: ["one", "two"],
    enabledTargets: [],
    createdAt: 1,
    updatedAt: 1,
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
    rootPath,
    projectRoot: scope === "project" ? "/work/app" : null,
    agentKeys,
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
    presetMemberSkills(preset({ skillIds: ["one", "gone"] }), [skill("one")]).map(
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
    enabledTargets: [enabledTarget("global", "/home/skills", "claude", "codex")],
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
    enabledTargets: [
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
      enabledTargets: [enabledTarget("global", "/home/skills", "claude")],
    }),
    preset({
      id: "p2",
      name: "Work",
      skillIds: ["one"],
      enabledTargets: [enabledTarget("global", "/home/skills", "claude")],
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
