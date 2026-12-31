import { join } from "path";
import { expect, test } from "nsh/test";
import { translate } from "../i18n";
import { buildDeploymentDrawer, deployFailureText, groupDeploymentSummary, planCandidates } from "./deploy";
import { displayPath } from "./paths";
import type {
  AgentAdapter,
  AgentDeploymentRecord,
  AgentRecord,
  AgentSummary,
  AppError,
  InstalledSkill,
  PathInfo,
} from "./types";

function pathInfo(overrides: Partial<PathInfo> = {}): PathInfo {
  return {
    exists: false,
    isLink: false,
    isDir: false,
    isFile: false,
    linkTarget: null,
    canonical: null,
    targetExists: false,
    targetIsDir: false,
    targetError: null,
    error: null,
    linkError: null,
    canonicalError: null,
    ...overrides,
  };
}

function pathOf(...parts: string[]): string {
  return displayPath(join(...parts));
}

function sourceInfoAt(path: string): PathInfo {
  return pathInfo({ exists: true, isDir: true, targetExists: true, targetIsDir: true, canonical: path });
}

const ROOT = pathOf("/home/user/.agent/skills");
const DATA = pathOf("/data");

function sourcePath(relpath: string): string {
  return pathOf(DATA, "skills", ...relpath.split("/"));
}

function finalPath(name: string): string {
  return pathOf(ROOT, name);
}

function skill(id: string, displayName = id, rootRelpath = id): InstalledSkill {
  return {
    id,
    displayName: displayName,
    rootRelpath: rootRelpath,
    rootKey: rootRelpath,
    source: null,
    installedRevision: null,
    remoteRevision: null,
    baselineHash: "hash",
    protectionHash: null,
    currentHash: "hash",
    localState: "clean",
    updateState: "unknown",
    updateCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastError: null,
  };
}

function agent(skillsPath = ROOT): AgentSummary {
  return {
    key: "test_agent",
    display_name: "Test Agent",
    is_custom: false,
    detected: true,
    visible: true,
    main_path: pathOf("/home/user/.agent"),
    skills_path: skillsPath,
    project_skills_relative: ".claude/skills",
    path_exists: true,
  };
}

function record(skillId: string, dirName: string, mode: AgentDeploymentRecord["mode"]): AgentDeploymentRecord {
  return { skillId: skillId, dirName: dirName, dirKey: dirName, mode };
}

function linkInfo(target: string, overrides: Partial<PathInfo> = {}): PathInfo {
  return pathInfo({ exists: true, isLink: true, targetExists: true, targetIsDir: true,
    canonical: target, linkTarget: target, ...overrides });
}

function drawer(
  skills: InstalledSkill[],
  records: AgentDeploymentRecord[],
  paths: [string, PathInfo | undefined][],
) {
  const plans = planCandidates(skills, records, ROOT, DATA);
  const infos = new Map<string, PathInfo | undefined>();
  for (const plan of plans) {
    if (plan.sourcePath !== null) infos.set(plan.sourcePath, sourceInfoAt(plan.sourcePath));
  }
  for (const [path, info] of paths) infos.set(path, info);
  return buildDeploymentDrawer({ agent: agent(), root: ROOT, records, plans,
    info: (path) => infos.has(path) ? infos.get(path) : pathInfo() });
}

test("recorded deployments keep withdrawal entries while missing or changed sites show anomalies", () => {
  const result = drawer(
    [skill("linked"), skill("copied"), skill("gone"), skill("changed"), skill("unsafe", "unsafe", "../escape")],
    [record("linked", "linked", "link"), record("copied", "copied", "copy"),
      record("gone", "gone", "copy"), record("changed", "changed", "link"), record("unsafe", "unsafe", "link")],
    [[finalPath("linked"), linkInfo(sourcePath("linked"), { canonical: null })],
      [finalPath("copied"), sourceInfoAt(finalPath("copied"))],
      [finalPath("changed"), linkInfo(sourcePath("copied"))]],
  );
  expect(result.candidates).toEqual([
    { skill_id: "changed", display_name: "changed", state: "deployed", mode: "link", anomaly: "entry_differs" },
    { skill_id: "copied", display_name: "copied", state: "deployed", mode: "copy" },
    { skill_id: "gone", display_name: "gone", state: "deployed", mode: "copy", anomaly: "deployment_missing" },
    { skill_id: "linked", display_name: "linked", state: "deployed", mode: "link" },
    { skill_id: "unsafe", display_name: "unsafe", state: "deployed", mode: "link", anomaly: "skill_files_missing" },
  ]);
});

test("unrecorded directories, files and links block adding without adopting existing content", () => {
  const foreign = pathOf("/elsewhere/skill");
  const broken = pathOf("/missing/skill");
  const result = drawer(
    ["directory", "file", "manual", "foreign", "broken", "special"].map((id) => skill(id)), [],
    [[finalPath("directory"), sourceInfoAt(finalPath("directory"))],
      [finalPath("file"), pathInfo({ exists: true, isFile: true, targetExists: true })],
      [finalPath("manual"), linkInfo(sourcePath("manual"))],
      [finalPath("foreign"), linkInfo(foreign)],
      [finalPath("broken"), linkInfo(broken, { canonical: null, targetExists: false, targetIsDir: false })],
      [finalPath("special"), pathInfo({ exists: true, targetExists: true })]],
  );
  expect(result.candidates.every((item) => item.state === "blocked")).toBe(true);
  expect(result.candidates.map(({ skill_id, reason, detail }) => [skill_id, reason, detail])).toEqual([
    ["broken", "dangling_link", broken], ["directory", "name_conflict", finalPath("directory")],
    ["file", "file_conflict", finalPath("file")], ["foreign", "foreign_link", foreign],
    ["manual", "name_conflict", "link"], ["special", "special_file", finalPath("special")],
  ]);
});

test("missing sources and failed inspections stay distinct from an available deployment name", () => {
  const result = drawer(
    ["missing-source", "unreadable", "denied-link", "uninspected", "available"].map((id) => skill(id)), [],
    [[sourcePath("missing-source"), pathInfo()], [finalPath("unreadable"), pathInfo({ error: "denied" })],
      [finalPath("denied-link"), linkInfo(sourcePath("denied-link"), {
        canonical: null, targetExists: false, targetIsDir: false, targetError: "denied",
      })], [finalPath("uninspected"), undefined]],
  );
  expect(result.candidates).toEqual([
    { skill_id: "available", display_name: "available", state: "available" },
    { skill_id: "denied-link", display_name: "denied-link", state: "blocked", reason: "unreadable", detail: "denied" },
    { skill_id: "missing-source", display_name: "missing-source", state: "blocked", reason: "skill_missing", detail: sourcePath("missing-source") },
    { skill_id: "uninspected", display_name: "uninspected", state: "blocked", reason: "unreadable", detail: "the entry could not be inspected" },
    { skill_id: "unreadable", display_name: "unreadable", state: "blocked", reason: "unreadable", detail: "denied" },
  ]);
});

test("drawer sorts names and respects recorded names and occupied nested basenames", () => {
  const result = drawer(
    [skill("owner", "Beta", "scope/original"), skill("nested", "Zulu", "scope/nested"), skill("competitor", "alpha", "reserved")],
    [record("owner", "reserved", "link")],
    [[finalPath("reserved"), linkInfo(sourcePath("scope/original"))],
      [finalPath("nested"), sourceInfoAt(finalPath("nested"))]],
  );
  expect(result.agent_key).toBe("test_agent");
  expect(result.root_path).toBe(ROOT);
  expect(result.candidates).toEqual([
    { skill_id: "competitor", display_name: "alpha", state: "blocked", reason: "name_taken", detail: "owner" },
    { skill_id: "owner", display_name: "Beta", state: "deployed", mode: "link" },
    { skill_id: "nested", display_name: "Zulu", state: "blocked", reason: "name_conflict", detail: finalPath("nested") },
  ]);
});
test("groups deployment pairs with Agent display names", () => {
  const adapters: AgentAdapter[] = [
    {
      key: "claude_code",
      displayName: "Claude Code",
      skillsDir: ".claude/skills",
      detectionDir: ".claude",
      projectSkillsDir: ".claude/skills",
    },
  ];
  const records: AgentRecord[] = [
    {
      key: "custom",
      displayName: "My Agent",
      globalSkillsPath: "/custom/skills",
      projectSkillsPath: null,
      projectSkillsRelative: null,
    },
  ];
  const summary = groupDeploymentSummary(
    [
      { skillId: "one", agentKey: "claude_code" },
      { skillId: "one", agentKey: "custom" },
      { skillId: "two", agentKey: "missing" },
    ],
    adapters,
    records,
  );

  expect(summary).toEqual([
    {
      skill_id: "one",
      agents: [
        { key: "claude_code", display_name: "Claude Code" },
        { key: "custom", display_name: "My Agent" },
      ],
    },
    { skill_id: "two", agents: [{ key: "missing", display_name: "missing" }] },
  ]);
});

test("explains global overlap and cross-scope conflicts separately", () => {
  const errorFor = (reason: string): AppError => ({
    code: "CONFLICT",
    message: reason,
    retryable: false,
    details: { reason },
  });
  const fallback = (error: AppError) => error.message;

  for (const language of ["zh_cn", "en"] as const) {
    const t = translate(language);
    const overlap = deployFailureText(t, fallback, errorFor("overlaps_global"));
    const mismatch = deployFailureText(t, fallback, errorFor("scope_mismatch"));
    expect(overlap).toBe(t("agents.deploy.projectOverlap"));
    expect(mismatch).toBe(t("agents.deploy.scopeMismatch"));
    expect(overlap).not.toBe(mismatch);
  }
});

test("explains a recovered link and a changed Agent root without treating them as removed", () => {
  for (const language of ["zh_cn", "en"] as const) {
    const t = translate(language);
    for (const [reason, key] of [
      ["link_not_dangling", "agents.cleanup.changed"],
      ["agent_root_changed", "agents.cleanup.rootChanged"],
      ["unreadable", "agents.deploy.unreadable"],
    ] as const) {
      expect(deployFailureText(t, (error) => error.message, {
        code: "CONFLICT", message: "kept", retryable: false, details: { reason },
      })).toBe(t(key));
    }
  }
});
