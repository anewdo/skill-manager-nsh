import { expect, test } from "nsh/test";
import { computeAgentSummaries, projectSkillsRoot } from "./agents";
import { directChildName, pathKey } from "./paths";
import type { AgentAdapter, AgentRecord, Settings } from "./types";

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    language: "zh_cn",
    theme: "system",
    proxy: { mode: "system", customUrl: null },
    githubMirror: { enabled: false, url: "https://gh-proxy.com" },
    showMarketAvatars: true,
    hiddenAgents: [],
    agentOrder: [],
    deployMode: "link",
    autoCheckUpdates: true,
    updateCheckIntervalHours: 3,
    projectHistory: [],
    ...overrides,
  };
}

function adapter(key: string, displayName: string): AgentAdapter {
  return {
    key,
    displayName: displayName,
    skillsDir: `.${key}/skills`,
    detectionDir: `.${key}`,
    projectSkillsDir: `.${key}/skills`,
  };
}

function record(key: string, displayName: string): AgentRecord {
  return {
    key,
    displayName: displayName,
    globalSkillsPath: `/tmp/${key}`,
    projectSkillsPath: null,
    projectSkillsRelative: `.${key}/skills`,
  };
}

test("places the Agent's project Skills directory under a project root", () => {
  const root = projectSkillsRoot({ project_skills_relative: ".claude/skills" }, "/work/app");
  expect(root !== null && pathKey(root) === pathKey("/work/app/.claude/skills")).toBe(true);
  expect(
    projectSkillsRoot({ project_skills_relative: null }, "/work/app"),
  ).toBeNull();
});

test("computes Agent summaries and recognizes only direct child paths", async () => {
  const summaries = await computeAgentSummaries({
    adapters: [adapter("claude_code", "Claude Code"), adapter("codex", "Codex")],
    records: [record("zeta", "Zeta"), record("alpha", "Alpha")],
    settings: settings({
      agentOrder: ["codex"],
      hiddenAgents: ["alpha"],
    }),
    home: "/home/user",
    pending: { codex: { paused: true, notes: ["pending"] } },
  });

  expect(summaries.map((agent) => agent.key)).toEqual([
    "codex",
    "claude_code",
    "alpha",
    "zeta",
  ]);
  const codex = summaries[0];
  expect(codex.deploy_paused).toBe(true);
  expect(codex.deploy_notes).toEqual(["pending"]);
  expect(codex.visible).toBe(true);
  const alpha = summaries[2];
  expect(alpha.is_custom).toBe(true);
  expect(alpha.detected).toBe(true);
  expect(alpha.visible).toBe(false);
  expect(alpha.project_skills_relative).toBe(".alpha/skills");
  expect(codex.project_skills_relative).toBe(".codex/skills");

  expect(directChildName("/home/user/skills", "/home/user/skills/demo")).toBe("demo");
  expect(directChildName("/home/user/skills", "/home/user/skills/nested/demo")).toBeNull();
  expect(directChildName("/home/user/skills", "/home/user/other/demo")).toBeNull();
  expect(directChildName("/home/user/skills", "/home/user/skills/../escape")).toBeNull();
  expect(pathKey("/home/user/skills/")).toBe(pathKey("/home/user/skills"));
});
