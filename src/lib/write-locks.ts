import { pathKey } from "./paths";

/**
 * Lock keys of one operation's write section (or whole run).
 *
 * Exclusive keys serialize every holder of the same key; shared keys let
 * concurrent holders in, and exclude exclusive holders. The whole set is
 * acquired atomically, so overlapping multi-key requests never deadlock.
 */
export interface WriteLockSet {
  exclusive?: readonly string[];
  shared?: readonly string[];
}

/** Mutual exclusion among library root namespace commits (install/import/rename/delete). */
export const LIBRARY_WRITE_KEY = "library:write";

/** A Skill's source folder in the central library (shared by deploys, exclusive for rename/delete/update). */
export function skillSourceLockKey(skillId: string): string {
  return `skill-source:${skillId}`;
}

/** One Agent's Skills root folder; shared between concurrent deployments into it. */
export function targetRootLockKey(root: string): string {
  return `target-root:${pathKey(root)}`;
}

/** One Skill's deployed folder under one target root: the unit of filesystem contention. */
export function deployEntryLockKey(root: string, skillId: string): string {
  return `deploy-entry:${pathKey(root)}:${skillId}`;
}

export function presetLockKey(presetId: string): string {
  return `preset:${presetId}`;
}

export function updateCheckLockKey(skillId: string): string {
  return `update-check:${skillId}`;
}

/** Locks for a single-skill deploy or retract into `root`. */
export function deploymentLocks(root: string, skillId: string): WriteLockSet {
  return {
    exclusive: [deployEntryLockKey(root, skillId)],
    shared: [targetRootLockKey(root), skillSourceLockKey(skillId)],
  };
}

/** Locks for toggling a whole Preset on one target `root`. */
export function presetTargetLocks(
  root: string,
  presetId: string,
  skillIds: readonly string[],
): WriteLockSet {
  return {
    exclusive: [
      presetLockKey(presetId),
      ...skillIds.map((skillId) => deployEntryLockKey(root, skillId)),
    ],
    shared: [targetRootLockKey(root), ...skillIds.map(skillSourceLockKey)],
  };
}

/** Locks for changing one Skill's membership across a Preset's enabled targets. */
export function presetMembershipLocks(
  enabledTargetRoots: readonly string[],
  presetId: string,
  skillId: string,
): WriteLockSet {
  return {
    exclusive: [
      presetLockKey(presetId),
      ...enabledTargetRoots.map((root) => deployEntryLockKey(root, skillId)),
    ],
    shared: [
      skillSourceLockKey(skillId),
      ...enabledTargetRoots.map(targetRootLockKey),
    ],
  };
}

export interface KeyedLockManager {
  acquire(locks: WriteLockSet, signal?: AbortSignal): Promise<() => void>;
}

interface NormalizedRequest {
  exclusive: Set<string>;
  shared: Set<string>;
}

interface Waiter {
  request: NormalizedRequest;
  resolve: (release: () => void) => void;
}

function normalize(locks: WriteLockSet): NormalizedRequest {
  const exclusive = new Set(locks.exclusive ?? []);
  const shared = new Set((locks.shared ?? []).filter((key) => !exclusive.has(key)));
  return {
    exclusive,
    shared,
  };
}

function isEmpty(request: NormalizedRequest): boolean {
  return request.exclusive.size === 0 && request.shared.size === 0;
}

/** Whether two requests touch a key in a mode at least one of them holds exclusively. */
function requestsConflict(left: NormalizedRequest, right: NormalizedRequest): boolean {
  for (const key of left.exclusive) {
    if (right.exclusive.has(key) || right.shared.has(key)) {
      return true;
    }
  }
  for (const key of left.shared) {
    if (right.exclusive.has(key)) {
      return true;
    }
  }
  return false;
}

/**
 * Process-local keyed read/write lock manager.
 *
 * Acquisition of all requested keys happens atomically under one synchronous
 * state transition. Among queued requests that conflict with each other,
 * priority is FIFO, which keeps a stream of shared deploys from starving a
 * library rename/delete writer (or vice versa).
 */
export function createKeyedLockManager(): KeyedLockManager {
  const exclusiveHeld = new Set<string>();
  const sharedHeld = new Map<string, number>();
  const waiters: Waiter[] = [];

  function canGrant(request: NormalizedRequest, self?: Waiter): boolean {
    // Only earlier waiters have priority over `self`; later waiters must never
    // block an earlier one, or adjacent conflicting requests would deadlock.
    const selfIndex = self === undefined ? -1 : waiters.indexOf(self);
    const earlier = selfIndex >= 0 ? waiters.slice(0, selfIndex) : waiters;
    for (const key of request.exclusive) {
      if (exclusiveHeld.has(key) || (sharedHeld.get(key) ?? 0) > 0) {
        return false;
      }
    }
    for (const key of request.shared) {
      if (exclusiveHeld.has(key)) {
        return false;
      }
    }
    // FIFO fairness: never overtake an earlier waiter this request conflicts with.
    for (const waiter of earlier) {
      if (requestsConflict(request, waiter.request)) {
        return false;
      }
    }
    return true;
  }

  function makeRelease(request: NormalizedRequest): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      for (const key of request.exclusive) {
        exclusiveHeld.delete(key);
      }
      for (const key of request.shared) {
        const count = sharedHeld.get(key) ?? 0;
        if (count <= 1) {
          sharedHeld.delete(key);
        } else {
          sharedHeld.set(key, count - 1);
        }
      }
      drain();
    };
  }

  function grant(request: NormalizedRequest): () => void {
    for (const key of request.exclusive) {
      exclusiveHeld.add(key);
    }
    for (const key of request.shared) {
      sharedHeld.set(key, (sharedHeld.get(key) ?? 0) + 1);
    }
    return makeRelease(request);
  }

  function drain(): void {
    for (const waiter of [...waiters]) {
      if (!waiters.includes(waiter)) {
        continue;
      }
      if (canGrant(waiter.request, waiter)) {
        const index = waiters.indexOf(waiter);
        if (index >= 0) {
          waiters.splice(index, 1);
        }
        waiter.resolve(grant(waiter.request));
      }
    }
  }

  async function acquire(locks: WriteLockSet, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw signal.reason;
    const request = normalize(locks);
    if (isEmpty(request)) {
      return () => {};
    }
    if (canGrant(request)) {
      return grant(request);
    }
    return await new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        request,
        resolve: (release) => {
          signal?.removeEventListener("abort", cancel);
          resolve(release);
        },
      };
      function cancel(): void {
        waiters.splice(waiters.indexOf(waiter), 1);
        reject(signal!.reason);
        drain();
      }
      waiters.push(waiter);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  return { acquire };
}
