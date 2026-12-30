import { expect, test } from "nsh/test";
import type {
  AgentDirectoryEntry,
  AgentSummary,
  AgentEntryKind,
} from "../../lib/types";
import { agentByKey, filterEntries, workspaceGroups, workspaceTargetKey } from "./model";
import { isWindows } from "../../lib/paths";

function agent(key: string, visible = true): AgentSummary {
  return {
    key,
    display_name: key,
    is_custom: false,
    detected: true,
    visible,
    main_path: `/home/${key}`,
    skills_path: `/home/${key}/skills`,
    project_skills_relative: `.${key}/skills`,
    path_exists: true,
  };
}

function entry(name: string, overrides: Partial<AgentDirectoryEntry> = {}): AgentDirectoryEntry {
  return {
    name,
    path: `/home/skills/${name}`,
    kind: "skill",
    managed: false,
    previewable: true,
    ...overrides,
  };
}

test("workspace groups visible members by directory while preserving Agent order", () => {
  const trae = { ...agent("trae"), project_skills_relative: ".trae/skills" };
  const cn = { ...agent("trae_cn"), project_skills_relative: ".trae/skills" };
  const agents = [cn, agent("hidden", false), trae, agent("codex")];
  expect(workspaceGroups(agents, "global", null).map((group) => group.members.map((member) => member.key)))
    .toEqual([["trae_cn"], ["trae"], ["codex"]]);
  const project = workspaceGroups(agents, "project", "/work/one");
  expect(project.map((group) => group.members.map((member) => member.key)))
    .toEqual([["trae_cn", "trae"], ["codex"]]);
  expect(project[0].key).toBe(workspaceTargetKey("project", "/work/one/.trae/skills"));
  expect(workspaceGroups([trae], "project", "/work/one")[0].key).toBe(project[0].key);
  expect(workspaceGroups(agents, "project", "/work/two")[0].key).not.toBe(project[0].key);
  expect(workspaceGroups([
    { ...agent("first"), skills_path: "C:/shared/skills" },
    { ...agent("second"), skills_path: "c:/SHARED/skills/" },
  ], "global", null)).toHaveLength(isWindows ? 1 : 2);
});

test("workspace keeps unselected projects and unavailable project directories in navigation", () => {
  const agents = [agent("ready"), { ...agent("unavailable"), project_skills_relative: null }];
  const unselected = workspaceGroups(agents, "project", null);
  expect(unselected.map((group) => group.root)).toEqual([null, null]);
  expect(new Set(unselected.map((group) => group.key)).size).toBe(2);
  const project = workspaceGroups(agents, "project", "/work/app");
  expect(project[1].root).toBeNull();
  expect(project[1].members[0].key).toBe("unavailable");
});

test("filters directory entries by name, display name, target and path", () => {
  const entries = [
    entry("alpha", {
      display_name: "Alpha Skill",
      skill_id: "skill-1",
    }),
    entry("beta", {
      kind: "external_link" as AgentEntryKind,
      detail: "/external/gamma",
    }),
    entry("delta", { path: "/elsewhere/delta" }),
  ];

  expect(filterEntries(entries, "").map((item) => item.name)).toEqual([
    "alpha",
    "beta",
    "delta",
  ]);
  expect(filterEntries(entries, "  ALPHA ").map((item) => item.name)).toEqual(["alpha"]);
  expect(filterEntries(entries, "gamma").map((item) => item.name)).toEqual(["beta"]);
  expect(filterEntries(entries, "elsewhere").map((item) => item.name)).toEqual(["delta"]);
  expect(filterEntries(entries, "missing")).toEqual([]);
});

test("agentByKey finds an Agent by its stable key", () => {
  const agents = [agent("claude_code"), agent("deepseek_harness")];
  expect(agentByKey(agents, "deepseek_harness")?.key).toBe("deepseek_harness");
  expect(agentByKey(agents, null)).toBe(null);
  expect(agentByKey(agents, "missing")).toBe(null);
});
