import { randomUUID } from "crypto";
import * as api from "./api";
import { appError, toAppError } from "./errors";
import { emitProgress } from "./operation";
import { cancelledOperationError } from "./queue";
import { urlSource } from "./url-source";
import { LIBRARY_WRITE_KEY } from "./write-locks";
import type {
  AppError,
  InstalledSkill,
  LocalImportItem,
  LocalImportReport,
  OperationContext,
  RepositorySnapshot,
  SkillMetadata,
  UrlCandidate,
  UrlDiscovery,
} from "./types";

interface CandidateEntry {
  candidate: UrlCandidate;
  metadata: SkillMetadata;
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
  for (const skill of await api.storeSkills()) {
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
        api.cancelTask(taskId);
      },
    };
    inflight = entry;
    let registered = false;
    let pendingSnapshot: RepositorySnapshot | null = null;
    let handedOff = false;
    try {
      api.registerTask(taskId);
      registered = true;
      if (requestGeneration !== generation) {
        api.cancelTask(taskId);
        throw cancelledOperationError();
      }
      const snapshot = await api.discoverUrlSnapshot(input, taskId);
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
        let source;
        try {
          source = urlSource(snapshot.repository, snapshot.reference, item.path);
        } catch (error) {
          issues.push({ path: item.path, error: toAppError(error) });
          continue;
        }
        const existing = bySource.get(source.sourceKey) ?? null;
        const candidate: UrlCandidate = {
          id: randomUUID(),
          name: item.metadata.name,
          description: item.metadata.description,
          path: item.path,
          source,
          existing,
        };
        entries.push({ candidate, metadata: item.metadata });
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
          api.unregisterTask(taskId);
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
      for (const entry of selected) {
        if (!bySource.has(entry.candidate.source.sourceKey)) {
          roots.push(entry.candidate.path);
        }
      }
      const failures = new Map<string, AppError>();
      if (roots.length > 0) {
        try {
          const validations = await api.validateUrlRoots(
            snapshot,
            roots,
            context.id,
            context.onEvent,
          );
          for (const validation of validations) {
            if (validation.error !== null) {
              failures.set(validation.root, validation.error);
            }
          }
        } catch (error) {
          const failure = toAppError(error);
          for (const root of roots) {
            failures.set(root, failure);
          }
        }
        const ready = roots.filter((root) => !failures.has(root));
        if (ready.length > 0) {
          try {
            await api.materializeUrlRoots(snapshot, ready, context.id, context.onEvent);
          } catch (error) {
            const failure = toAppError(error);
            for (const root of ready) {
              failures.set(root, failure);
            }
          }
        }
      }

      const total = selected.length;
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
              status: "failed",
              skill: null,
              error: rootError,
              unmanaged_copy: null,
            };
            report.items.push(item);
            continue;
          }
          const staged = await api.stageUrlSkill(
            snapshot,
            candidate.path,
            entry.metadata,
            context.id,
          );
          let outcome;
          try {
            outcome = await context.runWithWriteLock(() =>
              api.commitPrepared(
                staged,
                candidate.source,
                context.id,
                context.onEvent,
              ),
              { exclusive: [LIBRARY_WRITE_KEY] },
            );
          } finally {
            staged.dispose();
          }
          bySource.set(candidate.source.sourceKey, outcome.skill);
          const status = outcome.reused ? "existing" : "added";
          const item: LocalImportItem = {
            candidate_id: candidate.id,
            name: candidate.name,
            path: candidate.path,
            status,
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
