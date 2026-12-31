import { expect, test } from "nsh/test";
import { FsNative, StoreNative } from "skills-manager-nsh-native";
import { computeAgentSummaries, projectSkillsRoot, scanAgentDirectory } from "./agents";
import { buildDeploymentDrawer, planCandidates } from "./deploy";
import { directChildName, pathKey } from "./paths";
import { countSkills } from "../pages/agents/model";
import type { AgentAdapter, AgentDeploymentRecord, AgentRecord, AgentSummary, InstalledSkill, PathInfo, Settings } from "./types";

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
  });

  expect(summaries.map((agent) => agent.key)).toEqual([
    "codex",
    "claude_code",
    "alpha",
    "zeta",
  ]);
  const codex = summaries[0];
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

test("workspace and drawer agree on ownership, mismatched links and unreadable entries", async () => {
  const root = "D:/isolated/agent";
  const dataDir = "D:/isolated/data";
  const source = (id: string) => `${dataDir}/skills/${id}`;
  const info: PathInfo = { exists: true, isLink: false, isDir: true, isFile: false,
    linkTarget: null, canonical: null, targetExists: true, targetIsDir: true,
    targetError: null, error: null, linkError: null, canonicalError: null };
  const skill = (id: string): InstalledSkill => ({ id, displayName: `Skill ${id}`, rootRelpath: id,
    rootKey: id, source: null, installedRevision: null, remoteRevision: null, baselineHash: "hash",
    protectionHash: null, currentHash: "hash", localState: "clean", updateState: "unknown",
    updateCheckedAt: null, createdAt: 1, updatedAt: 1, lastError: null });
  const skills = ["linked", "copy", "wrong", "broken", "changed", "denied"].map(skill);
  skills.push({ ...skill("invalid-copy"), rootRelpath: "../escape" });
  const records: AgentDeploymentRecord[] = skills.map((item) => ({ skillId: item.id,
    dirName: item.id, dirKey: item.id, mode: item.id === "copy" || item.id === "invalid-copy" ? "copy" : "link" }));
  const agent: AgentSummary = { key: "test", display_name: "Test", is_custom: true, detected: true,
    visible: true, main_path: root, skills_path: root, project_skills_relative: null, path_exists: true };
  const link = (id: string): PathInfo => ({ ...info, isLink: true, isDir: false,
    linkTarget: source(id), canonical: source(id) });
  const facts = new Map<string, PathInfo>([
    ["linked", link("linked")], ["copy", info], ["manual", link("linked")],
    ["wrong", link("copy")],
    ["broken", { ...link("broken"), canonical: null, targetExists: false, targetIsDir: false }],
    ["changed", info], ["invalid-copy", info],
    ["denied", { ...link("denied"), canonical: null, targetExists: false, targetIsDir: false, targetError: "denied" }],
  ]);
  let rootInfo = info;
  const original = { scan: FsNative.scanSkillDirectory, inspect: FsNative.inspectPaths, records: StoreNative.deploymentsForRoot };
  FsNative.scanSkillDirectory = async () => ({ root: rootInfo, truncated: false,
    entries: [...facts].map(([name, entryInfo]) => ({ name, path: `${root}/${name}`, info: entryInfo,
      metadata: name === "copy" || name === "changed" || name === "invalid-copy" ? null : { name, description: `Actual ${name}` } })) });
  FsNative.inspectPaths = async (paths) => paths.map((path) => ({ ...info, canonical: path }));
  StoreNative.deploymentsForRoot = async () => records;
  try {
    const snapshot = await scanAgentDirectory({ agent, skills, dataDir });
    const byName = new Map(snapshot.entries.map((entry) => [entry.name, entry]));
    expect(countSkills(snapshot.entries)).toEqual({ managed: 3, total: 5 });
    expect(byName.get("invalid-copy")?.display_name).toBe("Skill invalid-copy");
    expect(byName.get("invalid-copy")?.managed).toBe(true);
    expect(byName.get("manual")?.managed).toBe(false);
    expect(byName.get("wrong")?.display_name).toBe("Skill copy");
    expect(byName.get("wrong")?.skill_id).toBe("wrong");
    expect(byName.get("wrong")?.managed_source).toBeUndefined();
    expect(byName.get("broken")?.kind).toBe("dangling_link");
    expect(byName.get("broken")?.skill_id).toBe("broken");
    expect(byName.get("changed")?.previewable).toBe(false);
    const drawer = buildDeploymentDrawer({ agent, root, records,
      plans: planCandidates(skills, records, root, dataDir),
      info: (path) => {
        const name = directChildName(root, path);
        return name === null ? info : facts.get(name);
      } });
    for (const candidate of drawer.candidates) {
      expect(candidate.anomaly).toBe(byName.get(candidate.skill_id)?.anomaly);
      expect(candidate.state).toBe("deployed");
    }
    expect(byName.get("denied")?.anomaly).toBe("unreadable");
    rootInfo = { ...info, exists: false, isDir: false, targetExists: false, targetIsDir: false };
    expect((await scanAgentDirectory({ agent, skills, dataDir })).error).toBeNull();
    rootInfo = { ...rootInfo, targetError: "denied" };
    expect((await scanAgentDirectory({ agent, skills, dataDir })).error?.message).toBe("denied");
  } finally {
    FsNative.scanSkillDirectory = original.scan;
    FsNative.inspectPaths = original.inspect;
    StoreNative.deploymentsForRoot = original.records;
  }
});
