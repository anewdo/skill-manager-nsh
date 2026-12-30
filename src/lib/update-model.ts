import type {
  GitIdentity,
  GitVerification,
  InstalledSkill,
  SkillSource,
  UpdateState,
} from "./types";

/** The verified content revision an update check resolved for one Skill. */
export interface RemoteContent {
  /** Normalized content hash, or null when a differing tree OID already proves a change. */
  hash: string | null;
  revision: string | null;
  verification: GitVerification | null;
}

function sameSource(left: SkillSource, right: SkillSource): boolean {
  return (
    left.sourceType === right.sourceType &&
    left.sourceKey === right.sourceKey &&
    (left.marketplaceSkillId ?? null) === (right.marketplaceSkillId ?? null) &&
    (left.repository ?? null) === (right.repository ?? null) &&
    (left.gitRef ?? null) === (right.gitRef ?? null) &&
    (left.subpath ?? null) === (right.subpath ?? null) &&
    (left.url ?? null) === (right.url ?? null) &&
    (left.path ?? null) === (right.path ?? null) &&
    (left.digest ?? null) === (right.digest ?? null)
  );
}

/** Whether a stored Git verification describes this Skill at the resolved reference. */
export function verificationMatches(
  verification: GitVerification,
  skill: InstalledSkill,
  source: SkillSource,
  reference: string,
): boolean {
  return (
    sameSource(verification.source, source) &&
    (verification.baselineHash ?? null) === (skill.baselineHash ?? null) &&
    verification.identity.reference === reference &&
    (source.subpath == null || source.subpath === verification.identity.root)
  );
}

/** The stored verification an update check may reuse, or null when it is stale. */
export function reusableVerification(
  previous: GitVerification | null,
  skill: InstalledSkill,
  source: SkillSource,
  reference: string,
): GitVerification | null {
  if (previous === null) {
    return null;
  }
  return verificationMatches(previous, skill, source, reference) ? previous : null;
}

/** Reuses a verified content hash when the remote revision has not changed. */
export function reusedByRevision(
  verification: GitVerification | null,
  revision: string,
): RemoteContent | null {
  if (verification === null || verification.identity.revision !== revision) {
    return null;
  }
  return {
    hash: verification.contentHash,
    revision,
    verification,
  };
}

/** Reuses a verified content hash when a new revision keeps the same Skill tree. */
export function reusedByTree(
  verification: GitVerification | null,
  root: string,
  identity: GitIdentity,
): RemoteContent | null {
  if (
    verification === null ||
    verification.identity.root !== root ||
    verification.identity.tree !== identity.tree
  ) {
    return null;
  }
  return {
    hash: verification.contentHash,
    revision: identity.revision,
    verification: { ...verification, identity },
  };
}

/** Builds verified remote content from a freshly staged Git Skill download. */
export function downloadedGitContent(
  source: SkillSource,
  identity: GitIdentity,
  baselineHash: string | null,
  contentHash: string,
  revision: string | null,
): RemoteContent {
  return {
    hash: contentHash,
    revision,
    verification: {
      source,
      identity,
      baselineHash: baselineHash,
      contentHash: contentHash,
    },
  };
}

/** Builds remote content from a download without Git identity, such as well-known. */
export function downloadedRemoteContent(
  hash: string,
  revision: string | null,
): RemoteContent {
  return { hash, revision, verification: null };
}

/**
 * Reports a tree-OID change without staging and hashing every file. The stored
 * verification is kept untouched because its contentHash still describes the old
 * tree; applyUpdate re-downloads and records a fresh verification on commit.
 */
export function treeChangedRemoteContent(
  verification: GitVerification,
  revision: string,
): RemoteContent {
  return {
    hash: null,
    revision,
    verification,
  };
}

/** The update state a successful check records against the installed baseline. */
export function updateStateFor(
  skill: InstalledSkill,
  remoteHash: string | null,
): UpdateState {
  return remoteHash !== null && skill.baselineHash === remoteHash ? "up_to_date" : "available";
}
