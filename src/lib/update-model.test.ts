import { expect, test } from "nsh/test";
import {
  downloadedGitContent,
  downloadedRemoteContent,
  reusableVerification,
  reusedByRevision,
  reusedByTree,
  treeChangedRemoteContent,
  updateStateFor,
  verificationMatches,
} from "./update-model";
import type { GitIdentity, GitVerification, InstalledSkill, SkillSource } from "./types";

function source(overrides: Partial<SkillSource> = {}): SkillSource {
  return {
    sourceType: "github",
    sourceKey: "github:owner/repo/skills/one",
    repository: "owner/repo",
    subpath: "skills/one",
    url: "https://github.com/owner/repo.git",
    ...overrides,
  };
}

function skill(overrides: Partial<InstalledSkill> = {}): InstalledSkill {
  return {
    id: "one",
    displayName: "one",
    rootRelpath: "one",
    rootKey: "one",
    source: source(),
    installedRevision: "a".repeat(40),
    remoteRevision: "a".repeat(40),
    baselineHash: "hash-one",
    protectionHash: null,
    currentHash: "hash-one",
    localState: "clean",
    updateState: "unknown",
    updateCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastError: null,
    ...overrides,
  };
}

function identity(overrides: Partial<GitIdentity> = {}): GitIdentity {
  return {
    reference: "refs/heads/main",
    root: "skills/one",
    revision: "a".repeat(40),
    tree: "t".repeat(40),
    ...overrides,
  };
}

function verification(overrides: Partial<GitVerification> = {}): GitVerification {
  return {
    source: source(),
    identity: identity(),
    baselineHash: "hash-one",
    contentHash: "remote-hash",
    ...overrides,
  };
}

test("verification matches only the same canonical source, baseline and reference", () => {
  const stored = verification();
  const skillRecord = skill();
  const canonical = source();

  expect(verificationMatches(stored, skillRecord, canonical, "refs/heads/main")).toBe(true);
  expect(verificationMatches(stored, skillRecord, canonical, "refs/heads/next")).toBe(false);
  expect(
    verificationMatches(
      stored,
      skill({ baselineHash: "other-baseline" }),
      canonical,
      "refs/heads/main",
    ),
  ).toBe(false);
  expect(
    verificationMatches(
      stored,
      skillRecord,
      source({ url: "https://github.com/owner/other.git" }),
      "refs/heads/main",
    ),
  ).toBe(false);
  expect(
    verificationMatches(
      stored,
      skillRecord,
      source({ subpath: "skills/two", sourceKey: "github:owner/repo/skills/two" }),
      "refs/heads/main",
    ),
  ).toBe(false);
});

test("a subpath-free source accepts a verification for any recorded root", () => {
  const marketplace = source({
    subpath: undefined,
    gitRef: undefined,
    marketplaceSkillId: "one",
    sourceKey: "github:owner/repo",
  });
  const stored = verification({
    source: marketplace,
    identity: identity({ root: "skills/one" }),
  });

  expect(
    verificationMatches(stored, skill({ source: marketplace }), marketplace, "refs/heads/main"),
  ).toBe(true);
});

test("reusable verification rejects stale records and missing baseline matches", () => {
  const stored = verification();
  const skillRecord = skill();

  expect(reusableVerification(null, skillRecord, source(), "refs/heads/main")).toBeNull();
  expect(
    reusableVerification(
      stored,
      skill({ baselineHash: null }),
      source(),
      "refs/heads/main",
    ),
  ).toBeNull();
  expect(reusableVerification(stored, skillRecord, source(), "refs/heads/main")).toBe(stored);
});

test("same revision reuses the verified content hash without fetching", () => {
  const stored = verification();
  const reused = reusedByRevision(stored, "a".repeat(40));

  expect(reused).not.toBeNull();
  expect(reused?.hash).toBe("remote-hash");
  expect(reused?.revision).toBe("a".repeat(40));
  expect(reused?.verification).toBe(stored);
  expect(reusedByRevision(stored, "b".repeat(40))).toBeNull();
  expect(reusedByRevision(null, "a".repeat(40))).toBeNull();
});

test("an unchanged tree under a new revision reuses the content hash with its new identity", () => {
  const stored = verification();
  const updated = identity({
    revision: "b".repeat(40),
    tree: "t".repeat(40),
  });
  const reused = reusedByTree(stored, "skills/one", updated);

  expect(reused).not.toBeNull();
  expect(reused?.hash).toBe("remote-hash");
  expect(reused?.revision).toBe("b".repeat(40));
  expect(reused?.verification?.identity).toEqual(updated);
  expect(reused?.verification?.contentHash).toBe("remote-hash");
  expect(reusedByTree(stored, "skills/one", identity({ tree: "changed" }))).toBeNull();
  expect(reusedByTree(stored, "skills/two", updated)).toBeNull();
  expect(reusedByTree(null, "skills/one", updated)).toBeNull();
});

test("downloaded content records Git verification only when identity exists", () => {
  const canonical = source();
  const gitIdentity = identity();
  const content = downloadedGitContent(canonical, gitIdentity, "hash-one", "fresh-hash", "c".repeat(40));

  expect(content.hash).toBe("fresh-hash");
  expect(content.revision).toBe("c".repeat(40));
  expect(content.verification).toEqual({
    source: canonical,
    identity: gitIdentity,
    baselineHash: "hash-one",
    contentHash: "fresh-hash",
  });

  const plain = downloadedRemoteContent("plain-hash", "digest-1");
  expect(plain).toEqual({ hash: "plain-hash", revision: "digest-1", verification: null });
});

test("tree-changed check reports available without hashing and keeps prior verification", () => {
  const stored = verification();
  const next = identity({ revision: "b".repeat(40), tree: "u".repeat(40) });
  const changed = treeChangedRemoteContent(stored, next.revision);

  expect(changed.hash).toBeNull();
  expect(changed.revision).toBe(next.revision);
  expect(changed.verification).toBe(stored);
  expect(changed.verification?.identity.tree).toBe(stored.identity.tree);
  expect(updateStateFor(skill({ baselineHash: stored.baselineHash }), changed.hash)).toBe(
    "available",
  );
  expect(reusedByRevision(stored, next.revision)).toBeNull();
});

test("update state compares the remote hash against the installed baseline", () => {
  expect(updateStateFor(skill({ baselineHash: "same" }), "same")).toBe("up_to_date");
  expect(updateStateFor(skill({ baselineHash: "old" }), "new")).toBe("available");
  expect(updateStateFor(skill({ baselineHash: null }), "new")).toBe("available");
  expect(updateStateFor(skill({ baselineHash: null }), null)).toBe("available");
});
