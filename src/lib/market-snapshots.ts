import { SourcesNative } from "skills-manager-nsh-native";
import { cancelledOperationError } from "./queue";
import { createKeyedLockManager } from "./write-locks";
import type { OperationTaskContext, RepositorySnapshot, SkillSource } from "./types";

const SNAPSHOT_IDLE_MS = 5 * 60 * 1000;
const MAX_SNAPSHOTS = 3;

interface PreviewVersion {
  revision: string | null;
  reference?: string | null;
}

interface SnapshotEntry {
  key: string;
  source: SkillSource;
  revision: string | null;
  reference: string | null;
  snapshot: RepositorySnapshot | null;
  users: number;
  lastAccessed: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface MarketSnapshotLease {
  run<T>(context: OperationTaskContext, use: (snapshot: RepositorySnapshot) => Promise<T>): Promise<T>;
  release(): void;
}

/** 市场任务在入队时保留引用，缓存淘汰仅移除缓存自身的持有。 */
export function createMarketSnapshotCache() {
  const entries = new Map<string, SnapshotEntry>();
  const liveEntries = new Set<SnapshotEntry>();
  const locks = createKeyedLockManager();

  function disposeUnused(entry: SnapshotEntry): void {
    if (entry.users === 0 && entries.get(entry.key) !== entry) {
      entry.snapshot?.dispose();
      entry.snapshot = null;
      liveEntries.delete(entry);
    }
  }

  function retire(entry: SnapshotEntry): void {
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    clearTimeout(entry.timer);
    disposeUnused(entry);
  }

  function touch(entry: SnapshotEntry): void {
    entry.lastAccessed = Date.now();
    if (entries.get(entry.key) !== entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => retire(entry), SNAPSHOT_IDLE_MS);
  }

  function retain(source: SkillSource, version?: PreviewVersion): MarketSnapshotLease {
    const now = Date.now();
    for (const entry of entries.values()) {
      if (now - entry.lastAccessed >= SNAPSHOT_IDLE_MS) retire(entry);
    }
    const key = `${source.repository ?? source.url}\u0000${source.gitRef ?? ""}`;
    const pinned = version?.revision != null;
    let entry = pinned
      ? [...liveEntries].find((item) => item.key === key && item.revision === version.revision &&
        (version.reference == null || item.reference === version.reference))
      : entries.get(key);
    if (entry === undefined) {
      entry = {
        key, source, revision: version?.revision ?? null, reference: version?.reference ?? null,
        snapshot: null, users: 0, lastAccessed: now,
      };
      liveEntries.add(entry);
      if (!pinned) entries.set(key, entry);
    }
    entry.users += 1;
    touch(entry);
    while (entries.size > MAX_SNAPSHOTS) {
      const oldest = [...entries.values()].reduce((left, right) =>
        left.lastAccessed <= right.lastAccessed ? left : right);
      retire(oldest);
    }
    const retained = entry;
    let released = false;
    return {
      async run(context, use) {
        let releaseLock: () => void;
        try {
          releaseLock = await locks.acquire({ exclusive: [key] }, context.signal);
        } catch (error) {
          if (context.signal?.aborted) throw cancelledOperationError();
          throw error;
        }
        try {
          if (context.isCancelRequested()) throw cancelledOperationError();
          if (retained.snapshot === null) {
            try {
              retained.snapshot = await SourcesNative.fetchSnapshot(
                retained.source, retained.reference, retained.revision, context.id, context.onEvent,
              );
              retained.reference = retained.snapshot.reference;
              retained.revision = retained.snapshot.revision;
            } catch (error) {
              if (retained.users === 1) retire(retained);
              throw error;
            }
          }
          if (context.isCancelRequested()) throw cancelledOperationError();
          return await use(retained.snapshot);
        } finally {
          touch(retained);
          releaseLock();
        }
      },
      release() {
        if (released) return;
        released = true;
        retained.users -= 1;
        disposeUnused(retained);
      },
    };
  }

  return { retain };
}

export const marketSnapshots = createMarketSnapshotCache();
