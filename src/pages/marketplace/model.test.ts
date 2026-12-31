import { expect, test } from "nsh/test";
import type { InstalledSkill, MarketplaceSkill, SourceType } from "../../lib/types";
import { findInstalledSource, installedSourceIndex, sourceIdentityKeys } from "../../lib/source";
import { SourcesNative } from "skills-manager-nsh-native";
import { availableAuthors, filterByAuthor, filterBySource, githubOwner, marketplaceDetailUrl } from "./model";

function entry(name: string, sourceType: SourceType = "github"): MarketplaceSkill {
  const source = sourceType === "well_known" ? "example.com" : "owner/repo";
  const [lineage] = SourcesNative.marketplaceSources([{ source, skillId: name }]);
  return {
    id: lineage.sourceKey,
    skill_id: name,
    name,
    source,
    installs: 10,
    lineage,
  };
}

function skill(id: string, sourceKey: string | null): InstalledSkill {
  return {
    id,
    displayName: id,
    rootRelpath: id,
    rootKey: id,
    source: sourceKey === null ? null : {
      sourceType: "github",
      sourceKey,
      repository: "owner/repo",
      subpath: id,
    },
    installedRevision: null,
    remoteRevision: null,
    baselineHash: null,
    protectionHash: null,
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
});

test("featured authors match GitHub owners exactly across repositories and preserve ranking order", () => {
  const from = (source: string, name: string) => ({ ...entry(name), source });
  const website = { ...entry("website", "well_known"), source: "anthropics" };
  const entries = [from("vercel-labs/skills", "first"), from("anthropics/skills", "second"),
    from("vercel-labs/agent-skills", "third"), from("vercel-labs-community/skills", "other"),
    from("VERCEL-LABS/examples", "case"), website, from("random/anthropics", "repo-name")];
  expect(availableAuthors(entries).map((author) => author.owner)).toEqual(["vercel-labs", "anthropics"]);
  expect(filterByAuthor(entries, "vercel-labs").map((item) => item.name)).toEqual(["first", "third", "case"]);
  expect(filterByAuthor(entries, "anthropics").map((item) => item.name)).toEqual(["second"]);
  expect(filterByAuthor(entries, "all")).toEqual(entries);
  expect(availableAuthors([website, from("unlisted/skills", "empty")])).toEqual([]);
});

test("builds skills.sh detail URLs using market IDs and encoded path segments", () => {
  const github = entry("market-name");
  github.lineage = { ...github.lineage, subpath: "skills/resolved-directory" };
  expect(marketplaceDetailUrl(github)).toBe("https://www.skills.sh/owner/repo/market-name");
  expect(marketplaceDetailUrl(entry("site-skill", "well_known")))
    .toBe("https://www.skills.sh/site/example.com/site-skill");
  expect(marketplaceDetailUrl({ ...github, skill_id: "nested/skill ?#中文" }))
    .toBe(`https://www.skills.sh/owner/repo/${encodeURIComponent("nested/skill ?#中文")}`);
  expect(marketplaceDetailUrl({ ...github, skill_id: "//evil.example/path" }))
    .toBe("https://www.skills.sh/owner/repo/%2F%2Fevil.example%2Fpath");
  for (const source of ["owner/repo/extra", "../repo", "owner/.", "owner/"]) {
    expect(marketplaceDetailUrl({ ...github, source })).toBeNull();
  }
  expect(marketplaceDetailUrl({ ...github, skill_id: ".." })).toBeNull();
  expect(marketplaceDetailUrl({ ...github, lineage: { ...github.lineage, sourceType: "folder" } })).toBeNull();
});

test("keeps missing library records installed in the marketplace", () => {
  const missing = skill("gone", "github:owner/repo/gone");
  missing.source!.marketplaceSkillId = "gone";
  missing.localState = "missing";
  const website = skill("two", null);
  website.source = entry("two", "well_known").lineage;
  const index = installedSourceIndex([
    skill("one", "github:owner/repo/one"),
    website,
    skill("local", null),
    missing,
  ]);

  expect(findInstalledSource(index, missing.source!)).toBe(missing);
  expect(findInstalledSource(index, entry("two", "well_known").lineage)).toBe(website);
  expect(findInstalledSource(index, entry("gone").lineage)).toBe(missing);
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
  const index = installedSourceIndex([installed]);
  expect(sourceIdentityKeys(installed.source)[0]).toBe(sourceIdentityKeys(entry("market-name").lineage)[0]);
  expect(findInstalledSource(index, entry("market-name").lineage)).toBe(installed);
  expect(findInstalledSource(index, {
    ...installed.source,
    marketplaceSkillId: undefined,
  })).toBe(installed);
  expect(findInstalledSource(index, entry("skills/real-directory").lineage)).toBeNull();
  const fromUrl = {
    ...installed,
    displayName: "market-name",
    source: { ...installed.source, marketplaceSkillId: undefined },
  };
  expect(findInstalledSource(installedSourceIndex([fromUrl]), entry("market-name").lineage))
    .toBeNull();

  for (const reference of ["refs/heads/main", "refs/heads/next", "refs/tags/main"]) {
    const explicit = {
      ...installed,
      source: {
        ...installed.source,
        gitRef: reference,
        sourceKey: `github:${JSON.stringify(["owner/repo", reference, "skills/real-directory"])}`,
      },
    };
    const explicitIndex = installedSourceIndex([explicit]);
    expect(findInstalledSource(explicitIndex, entry("market-name").lineage)).toBeNull();
    expect(findInstalledSource(explicitIndex, installed.source)).toBeNull();
    expect(findInstalledSource(explicitIndex, explicit.source)).toBe(explicit);
  }
});

test("takes the owner from a GitHub source and none from a website source", () => {
  expect(githubOwner(entry("a"))).toBe("owner");

  const website = entry("b", "well_known");
  website.source = "example.com";
  expect(githubOwner(website)).toBeNull();
});
