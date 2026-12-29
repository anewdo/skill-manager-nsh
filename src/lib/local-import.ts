import { FileDialog } from "nsh/desktop";
import * as api from "./api";
import { loadAgentAdapters, resolveAgents, type ResolvedAgentView } from "./agents";
import { appError, toAppError } from "./errors";
import { emitProgress } from "./operation";
import { logDiscovery, logImportReport } from "./import-log";
import {
  agentCandidateIdentity,
  agentCandidatePath,
  agentSourceId,
  beginRescan,
  emptyLocalState,
  folderCandidateIdentity,
  folderCandidatePath,
  folderRecordSource,
  forgetCandidates,
  insertSource,
  localCommitLockKeys,
  joinRelative,
  localCandidateId,
  localImportItemFromOutcome,
  localSnapshot,
  localSourceId,
  makeOrigin,
  zipCandidateIdentity,
  zipCandidatePath,
  zipRecordSource,
  type LocalCandidateRecord,
  type LocalSessionState,
  type LocalSourceRecord,
} from "./local-import-model";
import {
  displayPath,
  homeDirectory,
  nameKey,
} from "./paths";
import type {
  AppError,
  ExtractedArchive,
  LocalDiscovery,
  LocalImportReport,
  OperationContext,
  StagedSkill,
} from "./types";

const MAX_ENTRIES = 32768;
const MAX_CANDIDATES = 256;
const BACKUP_PREFIX = ".skills-manager-backup-";
const STAGING_PREFIX = ".skills-manager-staging-";

type AgentScanTarget = Pick<ResolvedAgentView, "key" | "display_name" | "skills_path">;

function failedSource(
  id: string,
  path: string,
  kind: "folder" | "zip" | "agent",
  issuePath: string,
  error: AppError,
): LocalSourceRecord {
  return {
    id,
    path,
    kind,
    digest: null,
    failed: true,
    issues: [{ path: issuePath, error }],
    candidates: [],
  };
}

async function resolvedAgents(): Promise<AgentScanTarget[]> {
  const [adapters, records, settings] = await Promise.all([
    loadAgentAdapters(),
    api.agentRecords(),
    api.getSettings(),
  ]);
  return resolveAgents({ adapters, records, settings, home: homeDirectory() });
}

export interface LocalImportSession {
  snapshot(): LocalDiscovery;
  choose(kind: "folder" | "zip"): Promise<LocalDiscovery | null>;
  addPaths(paths: string[]): Promise<LocalDiscovery>;
  scanAgents(): Promise<LocalDiscovery>;
  rescan(): Promise<LocalDiscovery>;
  discard(): Promise<LocalDiscovery>;
  importSelected(ids: string[], context: OperationContext): Promise<LocalImportReport>;
}

export function createLocalImportSession(): LocalImportSession {
  const state: LocalSessionState = emptyLocalState();
  const pinnedArchives = new Map<string, number>();

  function pinArchives(ids: Iterable<string>): void {
    for (const id of ids) {
      pinnedArchives.set(id, (pinnedArchives.get(id) ?? 0) + 1);
    }
  }

  function unpinArchives(ids: Iterable<string>): void {
    for (const id of ids) {
      const count = (pinnedArchives.get(id) ?? 0) - 1;
      if (count > 0) {
        pinnedArchives.set(id, count);
      } else {
        pinnedArchives.delete(id);
      }
    }
  }

  function archiveInUse(id: string): boolean {
    if ((pinnedArchives.get(id) ?? 0) > 0) {
      return true;
    }
    return state.sources.some((source) =>
      source.candidates.some((record) => record.archiveId === id)
    );
  }

  async function releaseUnused(archiveIds: Iterable<string | null>): Promise<void> {
    const unique = new Set<string>();
    for (const id of archiveIds) {
      if (id !== null) unique.add(id);
    }
    for (const id of unique) {
      if (archiveInUse(id)) continue;
      try {
        await api.releaseArchive(id);
      } catch {
        // A released archive handle is already gone when its operation was cancelled.
      }
    }
  }

  async function discoverFolder(path: string): Promise<LocalSourceRecord> {
    const id = localSourceId(path);
    let scan;
    try {
      scan = await api.scanSkillCandidates(path);
    } catch (error) {
      return failedSource(id, path, "folder", path, toAppError(error));
    }
    const candidates: LocalCandidateRecord[] = scan.candidates.map((scanned) => {
      const metadata = scanned.metadata;
      const root = displayPath(scanned.root);
      const candidatePath = folderCandidatePath(path, scanned.relative_root);
      const identity = folderCandidateIdentity(root);
      return {
        candidate: {
          id: localCandidateId(identity, metadata),
          name: metadata.name,
          description: metadata.description,
          origin: makeOrigin("folder", id, path),
          path: candidatePath,
        },
        root,
        metadata,
        recordSource: folderRecordSource(root),
        takeover: null,
        archiveId: null,
      };
    });
    return {
      id,
      path,
      kind: "folder",
      digest: null,
      failed: false,
      issues: scan.issues.map((issue) => ({
        path: folderCandidatePath(path, issue.relative_root),
        error: issue.error,
      })),
      candidates,
    };
  }

  async function discoverZip(
    path: string,
    oldDigest: string | null,
  ): Promise<LocalSourceRecord | null> {
    const id = localSourceId(path);
    let extracted: ExtractedArchive;
    try {
      extracted = await api.extractZip(path, oldDigest);
    } catch (error) {
      return failedSource(id, path, "zip", path, toAppError(error));
    }
    if (!extracted.changed) {
      return null;
    }
    const archiveId = extracted.id;
    const root = extracted.root;
    const digest = extracted.digest;
    if (archiveId === null || root === null || digest === null) {
      return failedSource(
        id,
        path,
        "zip",
        path,
        appError("INTERNAL", "ZIP extraction returned an incomplete handle"),
      );
    }
    let scan;
    try {
      scan = await api.scanSkillCandidates(root);
    } catch (error) {
      await releaseUnused([archiveId]);
      return failedSource(id, path, "zip", path, toAppError(error));
    }
    const candidates: LocalCandidateRecord[] = scan.candidates.map((scanned) => {
      const metadata = scanned.metadata;
      const relativeRoot = scanned.relative_root;
      const identity = zipCandidateIdentity(id, digest, relativeRoot);
      return {
        candidate: {
          id: localCandidateId(identity, metadata),
          name: metadata.name,
          description: metadata.description,
          origin: makeOrigin("zip", id, path),
          path: zipCandidatePath(path, relativeRoot),
        },
        root: joinRelative(root, relativeRoot),
        metadata,
        recordSource: zipRecordSource(path, relativeRoot),
        takeover: null,
        archiveId,
      };
    });
    if (candidates.length === 0) {
      await releaseUnused([archiveId]);
    }
    return {
      id,
      path,
      kind: "zip",
      digest,
      failed: false,
      issues: scan.issues.map((issue) => ({
        path: zipCandidatePath(path, issue.relative_root),
        error: issue.error,
      })),
      candidates,
    };
  }

  async function discoverAgentSource(
    agent: AgentScanTarget,
  ): Promise<LocalSourceRecord | null> {
    const root = displayPath(agent.skills_path);
    const id = agentSourceId(agent.key, root);
    let scan;
    try {
      scan = await api.scanSkillDirectory(root, MAX_ENTRIES);
    } catch (error) {
      return failedSource(id, root, "agent", root, toAppError(error));
    }
    const info = scan.root;
    if (info.error !== null) {
      // lstat itself failed (e.g. permission denied); never swallow it as a
      // missing root.
      return failedSource(id, root, "agent", root, appError("IO", info.error));
    }
    if (!info.target_exists) {
      if (info.target_error !== null) {
        return failedSource(id, root, "agent", root, appError("IO", info.target_error));
      }
      return null;
    }
    if (!info.target_is_dir) {
      return failedSource(
        id,
        root,
        "agent",
        root,
        appError("INVALID_INPUT", "agent skills directory is not a directory"),
      );
    }
    if (scan.truncated) {
      return failedSource(
        id,
        root,
        "agent",
        root,
        appError("INVALID_INPUT", `source contains more than ${MAX_ENTRIES} entries`),
      );
    }
    const deployments = await api.deploymentsForRoot(root);
    const deployedKeys = new Set(deployments.map((record) => record.dir_key));
    const home = homeDirectory();
    const candidates: LocalCandidateRecord[] = [];
    for (const entry of scan.entries) {
      if (
        entry.name.startsWith(BACKUP_PREFIX) ||
        entry.name.startsWith(STAGING_PREFIX) ||
        deployedKeys.has(nameKey(entry.name))
      ) {
        continue;
      }
      if (!entry.info.exists || entry.info.is_link || !entry.info.is_dir) {
        continue;
      }
      if (entry.metadata === null) {
        continue;
      }
      if (candidates.length >= MAX_CANDIDATES) {
        return failedSource(
          id,
          root,
          "agent",
          root,
          appError("INVALID_INPUT", `source contains more than ${MAX_CANDIDATES} SKILL.md candidates`),
        );
      }
      const metadata = entry.metadata;
      const identity = agentCandidateIdentity(agent.key, entry.path);
      candidates.push({
        candidate: {
          id: localCandidateId(identity, metadata),
          name: metadata.name,
          description: metadata.description,
          origin: makeOrigin("agent", id, agent.display_name),
          path: agentCandidatePath(entry.path),
        },
        root: entry.path,
        metadata,
        recordSource: null,
        takeover: {
          agent_key: agent.key,
          home,
          agent_root: root,
          source_root: entry.path,
          source_dir_name: entry.name,
        },
        archiveId: null,
      });
    }
    if (candidates.length === 0) {
      return null;
    }
    return {
      id,
      path: root,
      kind: "agent",
      digest: null,
      failed: false,
      issues: [],
      candidates,
    };
  }

  function snapshot(): LocalDiscovery {
    return localSnapshot(state);
  }

  async function addPaths(paths: string[]): Promise<LocalDiscovery> {
    if (paths.length === 0) {
      throw appError("INVALID_INPUT", "at least one local path is required");
    }
    state.issues = [];
    for (const input of paths) {
      let resolved;
      try {
        resolved = await api.resolveLocalPath(input);
      } catch (error) {
        state.issues.push({ path: input, error: toAppError(error) });
        continue;
      }
      const id = localSourceId(resolved.path);
      const existing = state.sources.find((source) => source.id === id);
      let source: LocalSourceRecord | null;
      if (resolved.kind === "folder") {
        source = await discoverFolder(resolved.path);
      } else {
        source = await discoverZip(resolved.path, existing?.digest ?? null);
      }
      if (source === null) {
        continue;
      }
      const removed = insertSource(state, source);
      await releaseUnused(removed.map((record) => record.archiveId));
    }
    const result = snapshot();
    logDiscovery("discover", result);
    return result;
  }

  async function scanAgents(): Promise<LocalDiscovery> {
    state.issues = [];
    const agents = await resolvedAgents();
    const discovered: LocalSourceRecord[] = [];
    for (const agent of agents) {
      const source = await discoverAgentSource(agent);
      if (source !== null) discovered.push(source);
    }
    const removed: LocalCandidateRecord[] = [];
    const kept: LocalSourceRecord[] = [];
    for (const existing of state.sources) {
      if (existing.kind === "agent") {
        removed.push(...existing.candidates);
      } else {
        kept.push(existing);
      }
    }
    state.sources = kept;
    for (const source of discovered) {
      removed.push(...insertSource(state, source));
    }
    await releaseUnused(removed.map((record) => record.archiveId));
    const result = snapshot();
    logDiscovery("scan-agents", result);
    return result;
  }

  async function rescan(): Promise<LocalDiscovery> {
    state.issues = [];
    const folderPaths = state.sources
      .filter((source) => source.kind === "folder")
      .map((source) => source.path);
    // ZIP sources stay in state.sources so their extracted handles stay alive;
    // release only once after all replacements are merged.
    const removed = beginRescan(state);
    for (const path of folderPaths) {
      const source = await discoverFolder(path);
      removed.push(...insertSource(state, source));
    }
    try {
      const agents = await resolvedAgents();
      for (const agent of agents) {
        const source = await discoverAgentSource(agent);
        if (source === null) continue;
        removed.push(...insertSource(state, source));
      }
    } catch (error) {
      state.issues.push({ path: homeDirectory(), error: toAppError(error) });
    }
    await releaseUnused(removed.map((record) => record.archiveId));
    const result = snapshot();
    logDiscovery("rescan", result);
    return result;
  }

  async function discard(): Promise<LocalDiscovery> {
    const removed: LocalCandidateRecord[] = [];
    for (const source of state.sources) {
      removed.push(...source.candidates);
    }
    state.sources = [];
    state.issues = [];
    await releaseUnused(removed.map((record) => record.archiveId));
    return snapshot();
  }

  async function importSelected(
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
    const recordsById = new Map<string, LocalCandidateRecord>();
    for (const source of state.sources) {
      for (const record of source.candidates) {
        if (!recordsById.has(record.candidate.id)) {
          recordsById.set(record.candidate.id, record);
        }
      }
    }
    const selected: LocalCandidateRecord[] = [];
    for (const id of uniqueIds) {
      const record = recordsById.get(id);
      if (record === undefined) {
        throw appError("CONFLICT", "candidate expired; rescan and select again", {
          details: { reason: "candidate_expired" },
        });
      }
      selected.push(record);
    }

    const archives = new Set<string>();
    for (const record of selected) {
      if (record.archiveId !== null) archives.add(record.archiveId);
    }
    pinArchives(archives);
    const report: LocalImportReport = { items: [] };
    try {
      for (let index = 0; index < selected.length; index += 1) {
        const record = selected[index];
        const candidate = record.candidate;
        const total = selected.length;
        const current = index + 1;
        let staged: StagedSkill | null = null;
        try {
          emitProgress(context, {
            phase: "copying",
            current,
            total,
            detail: candidate.name,
            cancellable: true,
          });
          staged = await api.stageLocalSkill(record.root, record.metadata, context.id);
          const handleId = staged.id;
          emitProgress(context, {
            phase: "validating",
            current,
            total,
            detail: candidate.name,
            cancellable: true,
          });
          const installing = {
            phase: "installing",
            current,
            total,
            detail: candidate.name,
            cancellable: false,
          };
          // Look up any existing library Skill before taking the locks so a
          // local re-import serializes with concurrent deploys of that Skill.
          const installed =
            record.recordSource !== null ? await api.storeSkills() : [];
          const outcome = await context.runWithWriteLock(
            () =>
              record.takeover !== null && record.recordSource === null
                ? api.commitTakeover(
                    handleId,
                    record.takeover,
                    installing,
                    context.id,
                    context.onEvent,
                  )
                : api.commitPrepared(
                    handleId,
                    record.recordSource,
                    installing,
                    context.id,
                    context.onEvent,
                  ),
            { exclusive: localCommitLockKeys(record.recordSource, installed) },
          );
          const item = localImportItemFromOutcome(candidate, outcome);
          report.items.push(item);
          const removed = forgetCandidates(state, new Set([candidate.id]));
          await releaseUnused(removed.map((entry) => entry.archiveId));
        } catch (error) {
          const failure = toAppError(error);
          const status = failure.code === "CANCELLED" ? "cancelled" : "failed";
          report.items.push({
            candidate_id: candidate.id,
            name: candidate.name,
            path: candidate.path,
            status,
            skill: null,
            error: failure,
            unmanaged_copy: null,
          });
        } finally {
          if (staged !== null) {
            try {
              await api.releaseStagedSkill(staged.id);
            } catch {
              // Releasing a staged handle is best effort and never changes the report.
            }
          }
        }
      }
    } finally {
      unpinArchives(archives);
      await releaseUnused(archives);
    }
    logImportReport("import", report);
    return report;
  }

  async function choose(kind: "folder" | "zip"): Promise<LocalDiscovery | null> {
    const paths =
      kind === "folder"
        ? await FileDialog.openFolders()
        : await FileDialog.openFiles({ filters: [{ name: "ZIP", extensions: ["zip"] }] });
    if (paths.length === 0) return null;
    return await addPaths(paths);
  }

  return { snapshot, choose, addPaths, scanAgents, rescan, discard, importSelected };
}

export const localImportSession: LocalImportSession = createLocalImportSession();
