import { expect, test } from "nsh/test";
import type {
  AgentDirectoryEntry,
  AgentSummary,
  AgentEntryKind,
} from "../../lib/types";
import { agentByKey, filterEntries } from "./model";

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
    deploy_paused: false,
    deploy_notes: [],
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
