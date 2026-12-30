import { join } from "path";
import { expect, test } from "nsh/test";
import { translate } from "../i18n";
import { buildDeploymentDrawer, deployFailureText, groupDeploymentSummary } from "./deploy";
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
    dangling: false,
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
  return pathInfo({ exists: true, isDir: true, canonical: path });
}

const ROOT = pathOf("/home/user/.agent/skills");
const DATA = pathOf("/data");

function sourcePath(relpath: string): string {
  return pathOf(DATA, "skills", ...relpath.split("/"));
}

function finalPath(name: string): string {
  return pathOf(ROOT, name);
}

function skill(id: string, displayName: string, rootRelpath = id): InstalledSkill {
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

test("builds drawer candidates from library, records and inspected paths", () => {
  const elsewhere = pathOf("/somewhere/else");
  const missingPath = pathOf("/missing/skill");
  const infos = new Map<string, PathInfo>([
    [sourcePath("one"), sourceInfoAt(sourcePath("one"))],
    [sourcePath("two"), sourceInfoAt(sourcePath("two"))],
    [sourcePath("three"), sourceInfoAt(sourcePath("three"))],
    [sourcePath("five"), sourceInfoAt(sourcePath("five"))],
    [sourcePath("six"), sourceInfoAt(sourcePath("six"))],
    [sourcePath("seven"), pathInfo()],
    [sourcePath("taken"), sourceInfoAt(sourcePath("taken"))],
    [sourcePath("nine"), sourceInfoAt(sourcePath("nine"))],
    [sourcePath("ten"), sourceInfoAt(sourcePath("ten"))],
    [sourcePath("eleven"), sourceInfoAt(sourcePath("eleven"))],
    [sourcePath("twelve"), sourceInfoAt(sourcePath("twelve"))],
    [sourcePath("thirteen"), sourceInfoAt(sourcePath("thirteen"))],
    [sourcePath("fourteen"), sourceInfoAt(sourcePath("fourteen"))],
    [sourcePath("fifteen"), sourceInfoAt(sourcePath("fifteen"))],
    [sourcePath("sixteen"), sourceInfoAt(sourcePath("sixteen"))],
    [sourcePath("seventeen"), pathInfo({ exists: true, isDir: true })],
    [sourcePath("scope/nested"), sourceInfoAt(sourcePath("scope/nested"))],
    [
      finalPath("one"),
      pathInfo({
        exists: true,
        isLink: true,
        targetExists: true,
        canonical: sourcePath("one"),
      }),
    ],
    [finalPath("two"), pathInfo({ exists: true, isDir: true })],
    [finalPath("three"), pathInfo()],
    [finalPath("five"), pathInfo({ exists: true, isDir: true })],
    [finalPath("six"), pathInfo()],
    [finalPath("taken"), pathInfo()],
    [finalPath("nine"), pathInfo({ exists: true, isDir: true })],
    [finalPath("ten"), pathInfo({ exists: true, isFile: true })],
    [finalPath("eleven"), pathInfo({ exists: true })],
    [
      finalPath("twelve"),
      pathInfo({
        exists: true,
        isLink: true,
        targetExists: true,
        canonical: elsewhere,
        linkTarget: elsewhere,
      }),
    ],
    [
      finalPath("thirteen"),
      pathInfo({
        exists: true,
        isLink: true,
        targetExists: false,
        dangling: true,
        linkTarget: missingPath,
      }),
    ],
    [finalPath("fourteen"), pathInfo({ error: "denied" })],
    [
      finalPath("fifteen"),
      pathInfo({
        exists: true,
        isLink: true,
        targetExists: false,
        targetError: "denied",
      }),
    ],
    [
      finalPath("seventeen"),
      pathInfo({
        exists: true,
        isLink: true,
        targetExists: true,
        linkTarget: sourcePath("seventeen"),
      }),
    ],
    [finalPath("nested"), pathInfo()],
  ]);

  const drawer = buildDeploymentDrawer({
    agent: agent(),
    records: [
      record("one", "one", "link"),
      record("two", "two", "copy"),
      record("three", "three", "copy"),
      record("four", "four", "link"),
      record("five", "five", "link"),
      record("seventeen", "seventeen", "link"),
      record("other", "taken", "link"),
    ],
    skills: [
      skill("one", "alpha deployed link"),
      skill("two", "beta deployed copy"),
      skill("three", "gamma deployment missing"),
      skill("four", "delta source missing", "../escape"),
      skill("five", "epsilon deployment differs"),
      skill("six", "zeta available"),
      skill("seven", "eta skill missing"),
      skill("eight", "theta name taken", "taken"),
      skill("nine", "iota real directory"),
      skill("ten", "kappa file"),
      skill("eleven", "lambda special"),
      skill("twelve", "mu foreign link"),
      skill("thirteen", "nu dangling link"),
      skill("fourteen", "xi unreadable"),
      skill("fifteen", "omicron unreadable target"),
      skill("sixteen", "pi uninspected"),
      skill("seventeen", "rho link fallback"),
      skill("eighteen", "sigma nested dir", "scope/nested"),
    ],
    dataDir: DATA,
    info: (path) => infos.get(path),
  });

  expect(drawer.agent_key).toBe("test_agent");
  expect(drawer.root_path).toBe(ROOT);
  expect(drawer.candidates).toEqual([
    { skill_id: "one", display_name: "alpha deployed link", state: "deployed", mode: "link" },
    { skill_id: "two", display_name: "beta deployed copy", state: "deployed", mode: "copy" },
    {
      skill_id: "four",
      display_name: "delta source missing",
      state: "deployed",
      mode: "link",
      detail: "skill_files_missing",
    },
    {
      skill_id: "five",
      display_name: "epsilon deployment differs",
      state: "deployed",
      mode: "link",
      detail: "entry_differs",
    },
    {
      skill_id: "seven",
      display_name: "eta skill missing",
      state: "blocked",
      reason: "skill_missing",
      detail: sourcePath("seven"),
    },
    {
      skill_id: "three",
      display_name: "gamma deployment missing",
      state: "deployed",
      mode: "copy",
      detail: "deployment_missing",
    },
    {
      skill_id: "nine",
      display_name: "iota real directory",
      state: "blocked",
      reason: "name_conflict",
      detail: finalPath("nine"),
    },
    {
      skill_id: "ten",
      display_name: "kappa file",
      state: "blocked",
      reason: "file_conflict",
      detail: finalPath("ten"),
    },
    {
      skill_id: "eleven",
      display_name: "lambda special",
      state: "blocked",
      reason: "special_file",
      detail: finalPath("eleven"),
    },
    {
      skill_id: "twelve",
      display_name: "mu foreign link",
      state: "blocked",
      reason: "foreign_link",
      detail: elsewhere,
    },
    {
      skill_id: "thirteen",
      display_name: "nu dangling link",
      state: "blocked",
      reason: "dangling_link",
      detail: missingPath,
    },
    {
      skill_id: "fifteen",
      display_name: "omicron unreadable target",
      state: "blocked",
      reason: "unreadable",
      detail: "denied",
    },
    {
      skill_id: "sixteen",
      display_name: "pi uninspected",
      state: "blocked",
      reason: "unreadable",
      detail: "the entry could not be inspected",
    },
    { skill_id: "seventeen", display_name: "rho link fallback", state: "deployed", mode: "link" },
    { skill_id: "eighteen", display_name: "sigma nested dir", state: "available" },
    {
      skill_id: "eight",
      display_name: "theta name taken",
      state: "blocked",
      reason: "name_taken",
      detail: "other",
    },
    {
      skill_id: "fourteen",
      display_name: "xi unreadable",
      state: "blocked",
      reason: "unreadable",
      detail: "denied",
    },
    { skill_id: "six", display_name: "zeta available", state: "available" },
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
