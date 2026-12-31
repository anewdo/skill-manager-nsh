import { GitNative, LibraryNative, StoreNative, TasksNative } from "skills-manager-nsh-native";
import { randomUUID } from "crypto";
import { appError, toAppError } from "./errors";
import { emitProgress } from "./operation";
import { skillRootPath } from "./library";
import { appDataDirectory } from "./paths";
import { requireLibraryDirectory } from "./skill-file";
import { cancelledOperationError } from "./queue";
import { LIBRARY_WRITE_KEY } from "./write-locks";
import type {
  AppError,
  InstalledSkill,
  LocalImportItem,
  LocalImportReport,
  OperationContext,
  RepositorySnapshot,
  StagedSkill,
  UrlCandidate,
  UrlDiscovery,
} from "./types";

interface CandidateEntry {
  candidate: UrlCandidate;
}

interface ActiveSession {
  view: UrlDiscovery;
  entries: CandidateEntry[];
  snapshot: RepositorySnapshot;
}

interface InflightDiscovery {
  taskId: string;
  cancel(): void;
}

function expiredError(): AppError {
  return appError("CONFLICT", "URL discovery expired; discover and select again", {
    details: { reason: "discovery_expired" },
  });
}

async function installedBySource(): Promise<Map<string, InstalledSkill>> {
  const bySource = new Map<string, InstalledSkill>();
  for (const skill of await StoreNative.skills()) {
    if (skill.source !== null) {
      bySource.set(skill.source.sourceKey, skill);
    }
  }
  return bySource;
}

export interface UrlImportSession {
  snapshot(): UrlDiscovery | null;
  discover(input: string): Promise<UrlDiscovery>;
  discard(): Promise<void>;
  importSelected(
    sessionId: string,
    ids: string[],
    context: OperationContext,
  ): Promise<LocalImportReport>;
}

export function createUrlImportSession(): UrlImportSession {
  let generation = 0;
  let current: ActiveSession | null = null;
  let inflight: InflightDiscovery | null = null;
  const busySnapshots = new Set<RepositorySnapshot>();
  const retiredSnapshots = new Set<RepositorySnapshot>();

  /** Disposes a retired snapshot once no running import still reads its checkout. */
  function retireSnapshot(snapshot: RepositorySnapshot): void {
    if (busySnapshots.has(snapshot)) {
      retiredSnapshots.add(snapshot);
    } else {
      snapshot.dispose();
    }
  }

  function cancelInflight(): void {
    const entry = inflight;
    if (entry === null) return;
    inflight = null;
    try {
      entry.cancel();
    } catch {
      // Cancelling a discovery that already finished is harmless.
    }
  }

  async function discover(input: string): Promise<UrlDiscovery> {
    const requestGeneration = ++generation;
    cancelInflight();
    const previous = current;
    current = null;
    if (previous !== null) {
      retireSnapshot(previous.snapshot);
    }
    if (requestGeneration !== generation) {
      throw cancelledOperationError();
    }

    const taskId = `url-discover-${randomUUID()}`;
    const entry: InflightDiscovery = {
      taskId,
      cancel: () => {
        TasksNative.cancel(taskId);
      },
    };
    inflight = entry;
    let registered = false;
    let pendingSnapshot: RepositorySnapshot | null = null;
    let handedOff = false;
    try {
      TasksNative.register(taskId);
      registered = true;
      if (requestGeneration !== generation) {
        TasksNative.cancel(taskId);
        throw cancelledOperationError();
      }
      const snapshot = await GitNative.discover(input, taskId, () => {});
      pendingSnapshot = snapshot;
      if (requestGeneration !== generation) {
        throw cancelledOperationError();
      }
      const entries: CandidateEntry[] = [];
      const issues: { path: string; error: AppError }[] = [];
      const bySource = await installedBySource();
      for (const item of snapshot.candidates) {
        if (item.metadata === null) {
          issues.push({
            path: item.path,
            error: appError(
              "INVALID_SKILL",
              "SKILL.md must be a regular UTF-8 file with valid frontmatter within 1 MiB",
            ),
          });
          continue;
        }
        const source = item.source;
        if (source === null) {
          issues.push({
            path: item.path,
            error:
              item.sourceError ??
              appError("INVALID_INPUT", "invalid URL candidate source"),
          });
          continue;
        }
        const existing = bySource.get(source.sourceKey) ?? null;
        if (existing !== null) {
          try {
            await requireLibraryDirectory(skillRootPath(appDataDirectory(), existing.rootRelpath), existing.id);
          } catch (error) {
            issues.push({ path: item.path, error: toAppError(error) });
          }
        }
        const candidate: UrlCandidate = {
          id: randomUUID(),
          name: item.metadata.name,
          description: item.metadata.description,
          path: item.path,
          source,
          existing,
        };
        entries.push({ candidate });
      }
      if (requestGeneration !== generation) {
        throw cancelledOperationError();
      }
      const view: UrlDiscovery = {
        session_id: randomUUID(),
        repository: snapshot.repository,
        git_ref: snapshot.reference,
        revision: snapshot.revision,
        candidates: entries.map((candidate) => candidate.candidate),
        issues,
      };
      if (entries.length > 0) {
        current = { view, entries, snapshot };
        handedOff = true;
      }
      return view;
    } finally {
      if (pendingSnapshot !== null && !handedOff) {
        retireSnapshot(pendingSnapshot);
      }
      if (registered) {
        try {
          TasksNative.unregister(taskId);
        } catch {
          // Unregistering the discovery task's cancellation token never changes the discovery result.
        }
      }
      if (inflight === entry) {
        inflight = null;
      }
    }
  }

  async function discard(): Promise<void> {
    generation += 1;
    cancelInflight();
    const previous = current;
    current = null;
    if (previous !== null) {
      retireSnapshot(previous.snapshot);
    }
  }

  async function importSelected(
    sessionId: string,
    ids: string[],
    context: OperationContext,
  ): Promise<LocalImportReport> {
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }
    if (uniqueIds.length === 0) {
      throw appError("INVALID_INPUT", "select at least one candidate");
    }
    const active = current;
    if (active === null || active.view.session_id !== sessionId) {
      throw expiredError();
    }
    const byId = new Map<string, CandidateEntry>();
    for (const entry of active.entries) {
      byId.set(entry.candidate.id, entry);
    }
    const selected: CandidateEntry[] = [];
    for (const id of uniqueIds) {
      const entry = byId.get(id);
      if (entry === undefined) {
        throw expiredError();
      }
      selected.push(entry);
    }
    const snapshot = active.snapshot;
    busySnapshots.add(snapshot);
    const report: LocalImportReport = { items: [] };
    const completed = new Set<string>();
    try {
      const bySource = await installedBySource();
      const roots: string[] = [];
      const seenRoots = new Set<string>();
      for (const entry of selected) {
        if (bySource.has(entry.candidate.source.sourceKey)) continue;
        if (seenRoots.has(entry.candidate.path)) continue;
        seenRoots.add(entry.candidate.path);
        roots.push(entry.candidate.path);
      }
      const failures = new Map<string, AppError>();
      const stagedByRoot = new Map<string, StagedSkill>();
      if (roots.length > 0) {
        try {
          const prepared = await GitNative.prepareRoots(
            snapshot,
            roots,
            context.id,
            context.onEvent,
          );
          for (const item of prepared) {
            const staged = item.staged();
            if (staged !== null) {
              stagedByRoot.set(item.root, staged);
            } else {
              failures.set(
                item.root,
                item.error ??
                  appError("INTERNAL", `URL root preparation failed: ${item.root}`),
              );
            }
          }
        } catch (error) {
          const failure = toAppError(error);
          for (const root of roots) {
            failures.set(root, failure);
          }
        }
      }

      const total = selected.length;
      try {
        for (let index = 0; index < selected.length; index += 1) {
          const entry = selected[index];
          const candidate = entry.candidate;
          const itemPosition = index + 1;
          try {
            emitProgress(context, {
              phase: "validating",
              current: itemPosition,
              total,
              detail: candidate.name,
              cancellable: true,
            });
            const existing = bySource.get(candidate.source.sourceKey) ?? null;
            if (existing !== null) {
              await requireLibraryDirectory(skillRootPath(appDataDirectory(), existing.rootRelpath), existing.id);
              const item: LocalImportItem = {
                candidate_id: candidate.id,
                name: candidate.name,
                path: candidate.path,
                status: "existing",
                skill: existing,
                error: null,
                unmanaged_copy: null,
              };
              report.items.push(item);
              completed.add(candidate.id);
              continue;
            }
            const rootError = failures.get(candidate.path);
            if (rootError !== undefined) {
              const item: LocalImportItem = {
                candidate_id: candidate.id,
                name: candidate.name,
                path: candidate.path,
                status: rootError.code === "CANCELLED" ? "cancelled" : "failed",
                skill: null,
                error: rootError,
                unmanaged_copy: null,
              };
              report.items.push(item);
              continue;
            }
            const staged = stagedByRoot.get(candidate.path);
            if (staged === undefined) {
              throw appError("INTERNAL", `missing prepared staging for root: ${candidate.path}`);
            }
            stagedByRoot.delete(candidate.path);
            let outcome;
            try {
              outcome = await context.runWithWriteLock(
                () =>
                  LibraryNative.commitPrepared(
                    staged,
                    null,
                    context.id,
                    context.onEvent,
                  ),
                { exclusive: [LIBRARY_WRITE_KEY] },
              );
            } finally {
              staged.dispose();
            }
            bySource.set(candidate.source.sourceKey, outcome.skill);
            const item: LocalImportItem = {
              candidate_id: candidate.id,
              name: candidate.name,
              path: candidate.path,
              status: "added",
              skill: outcome.skill,
              error: null,
              unmanaged_copy: null,
            };
            report.items.push(item);
            completed.add(candidate.id);
          } catch (error) {
            const failure = toAppError(error);
            const status = failure.code === "CANCELLED" ? "cancelled" : "failed";
            const item: LocalImportItem = {
              candidate_id: candidate.id,
              name: candidate.name,
              path: candidate.path,
              status,
              skill: null,
              error: failure,
              unmanaged_copy: null,
            };
            report.items.push(item);
          }
        }
      } finally {
        for (const staged of stagedByRoot.values()) {
          try {
            staged.dispose();
          } catch {
            // Leftover staged instances may already have been disposed or consumed.
          }
        }
        stagedByRoot.clear();
      }

      if (current !== null && current.snapshot === snapshot) {
        const remainingEntries = current.entries.filter(
          (entry) => !completed.has(entry.candidate.id),
        );
        if (remainingEntries.length === 0) {
          current = null;
          retireSnapshot(snapshot);
        } else {
          current = {
            snapshot,
            entries: remainingEntries,
            view: {
              ...current.view,
              candidates: remainingEntries.map((entry) => entry.candidate),
            },
          };
        }
      }
      return report;
    } finally {
      busySnapshots.delete(snapshot);
      if (retiredSnapshots.delete(snapshot)) {
        snapshot.dispose();
      }
    }
  }

  function snapshot(): UrlDiscovery | null {
    return current?.view ?? null;
  }

  return { snapshot, discover, discard, importSelected };
}

export const urlImportSession: UrlImportSession = createUrlImportSession();
