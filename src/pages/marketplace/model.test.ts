import { expect, test } from "nsh/test";
import type { InstalledSkill, MarketplaceSkill, SourceType } from "../../lib/types";
import { filterBySource, githubOwner, installedLineages } from "./model";

function entry(name: string, sourceType: SourceType = "github"): MarketplaceSkill {
  return {
    id: `${sourceType}:owner/repo/${name}`,
    skill_id: name,
    name,
    source: "owner/repo",
    installs: 10,
    lineage: {
      sourceType: sourceType,
      sourceKey: `${sourceType}:owner/repo/${name}`,
      repository: "owner/repo",
      subpath: name,
    },
  };
}

function skill(id: string, sourceKey: string | null): InstalledSkill {
  return {
    id,
    displayName: id,
    rootRelpath: id,
    rootKey: id,
    source: sourceKey === null ? null : { sourceType: "github", sourceKey: sourceKey },
    installedRevision: null,
    remoteRevision: null,
    baselineHash: null,
    currentHash: null,
    localState: "clean",
    updateState: "unknown",
    updateCheckedAt: null,
    createdAt: 0,
    updatedAt: 0,
    lastError: null,
  };
}

test("filters the entries by source type", () => {
  const entries = [entry("a"), entry("b", "well_known"), entry("c")];

  expect(filterBySource(entries, "all")).toEqual(entries);
  expect(filterBySource(entries, "github").map((item) => item.name)).toEqual(["a", "c"]);
  expect(filterBySource(entries, "well_known").map((item) => item.name)).toEqual(["b"]);
  expect(filterBySource(entries, "all")).not.toBe(entries);
});

test("collects the lineage keys of the skills whose files still exist", () => {
  const missing = skill("gone", "github:owner/repo/gone");
  missing.localState = "missing";
  const keys = installedLineages([
    skill("one", "github:owner/repo/one"),
    skill("two", "well-known:example.com/two"),
    skill("local", null),
    missing,
  ]);

  expect([...keys].sort()).toEqual(["github:owner/repo/one", "well-known:example.com/two"]);
});

test("recognizes a marketplace entry after its real repository directory is resolved", () => {
  const installed = skill("display-name", "github:owner/repo/skills/real-directory");
  installed.source = {
    sourceType: "github",
    sourceKey: "github:owner/repo/skills/real-directory",
    repository: "owner/repo",
    subpath: "skills/real-directory",
    marketplaceSkillId: "market-name",
  };
  expect([...installedLineages([installed])].sort()).toEqual([
    "github:owner/repo/market-name",
    "github:owner/repo/skills/real-directory",
  ]);
});

test("takes the owner from a GitHub source and none from a website source", () => {
  expect(githubOwner(entry("a"))).toBe("owner");

  const website = entry("b", "well_known");
  website.source = "example.com";
  expect(githubOwner(website)).toBeNull();
});
