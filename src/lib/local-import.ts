import { FsNative, LibraryNative, StoreNative } from "skills-manager-nsh-native";
import { FileDialog } from "nsh/desktop";
import * as api from "./api";
import { loadAgentAdapters, resolveAgents, type ResolvedAgentView } from "./agents";
import { appError, missingLibraryError, toAppError } from "./errors";
import { emitProgress } from "./operation";
import { logDiscovery, logImportReport } from "./import-log";
import { localStateFromBaseline, readSkillContentSummary, skillRootPath } from "./library";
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
  localSourceSkill,
  makeOrigin,
  zipCandidateIdentity,
  zipCandidatePath,
  zipRecordSource,
  type LocalCandidateRecord,
  type LocalSessionState,
  type LocalSourceRecord,
} from "./local-import-model";
import {
  appDataDirectory,
  displayPath,
  homeDirectory,
  nameKey,
} from "./paths";
import type {
  AppError,
  ExtractedArchive,
  LocalDiscovery,
  LocalImportReport,
  LocalReimportChange,
  OperationContext,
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
    archive: null,
    issues: [{ path: issuePath, error }],
    candidates: [],
  };
}

async function resolvedAgents(): Promise<AgentScanTarget[]> {
  const [adapters, records, settings] = await Promise.all([
    loadAgentAdapters(),
    StoreNative.agentRecords(),
    StoreNative.getSettings(),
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
  inspectSelected(ids: string[]): Promise<LocalImportInspection>;
  importSelected(
    ids: string[],
    context: OperationContext,
    confirmedLocal: readonly LocalReimportChange[],
  ): Promise<LocalImportReport>;
}

export interface LocalImportInspection {
  changes: LocalReimportChange[];
  skillIds: string[];
  takeoverRoots: string[];
}

export function createLocalImportSession(): LocalImportSession {
  const state: LocalSessionState = emptyLocalState();
  const ownedArchives = new Set<ExtractedArchive>();
  const importingArchives = new Set<ExtractedArchive>();

  /** Disposes archives no longer referenced by session sources or running imports. */
  function reapArchives(): void {
    const referenced = new Set<ExtractedArchive>(importingArchives);
    for (const source of state.sources) {
      if (source.archive !== null) {
        referenced.add(source.archive);
      }
    }
    for (const archive of [...ownedArchives]) {
      if (referenced.has(archive)) continue;
      ownedArchives.delete(archive);
      archive.dispose();
    }
  }

  async function discoverFolder(path: string): Promise<LocalSourceRecord> {
    const id = localSourceId(path);
    let scan;
    try {
      scan = await FsNative.scanSkillCandidates(path);
    } catch (error) {
      return failedSource(id, path, "folder", path, toAppError(error));
    }
    const candidates: LocalCandidateRecord[] = scan.candidates.map((scanned) => {
      const metadata = scanned.metadata;
      const root = displayPath(scanned.root);
      const candidatePath = folderCandidatePath(path, scanned.relativeRoot);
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
      };
    });
    return {
      id,
      path,
      kind: "folder",
      digest: null,
      failed: false,
      archive: null,
      issues: scan.issues.map((issue) => ({
        path: folderCandidatePath(path, issue.relativeRoot),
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
    let extracted: ExtractedArchive | null;
    try {
      extracted = await api.extractZip(path, oldDigest);
    } catch (error) {
      return failedSource(id, path, "zip", path, toAppError(error));
    }
    if (extracted === null) {
      return null;
    }
    const root = extracted.root;
    const digest = extracted.digest;
    let scan;
    try {
      scan = await FsNative.scanSkillCandidates(root);
    } catch (error) {
      extracted.dispose();
      return failedSource(id, path, "zip", path, toAppError(error));
    }
    const candidates: LocalCandidateRecord[] = scan.candidates.map((scanned) => {
      const metadata = scanned.metadata;
      const relativeRoot = scanned.relativeRoot;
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
      };
    });
    const keepArchive = candidates.length > 0;
    if (keepArchive) {
      ownedArchives.add(extracted);
    } else {
      extracted.dispose();
    }
    return {
      id,
      path,
      kind: "zip",
      digest,
      failed: false,
      archive: keepArchive ? extracted : null,
      issues: scan.issues.map((issue) => ({
        path: zipCandidatePath(path, issue.relativeRoot),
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
      scan = await FsNative.scanSkillDirectory(root, MAX_ENTRIES);
    } catch (error) {
      return failedSource(id, root, "agent", root, toAppError(error));
    }
    const info = scan.root;
    if (info.error !== null) {
      // lstat itself failed (e.g. permission denied); never swallow it as a
      // missing root.
      return failedSource(id, root, "agent", root, appError("IO", info.error));
    }
    if (!info.targetExists) {
      if (info.targetError !== null) {
        return failedSource(id, root, "agent", root, appError("IO", info.targetError));
      }
      return null;
    }
    if (!info.targetIsDir) {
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
    const deployments = await StoreNative.deploymentsForRoot(root);
    const deployedKeys = new Set(deployments.map((record) => record.dirKey));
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
      if (!entry.info.exists || entry.info.isLink || !entry.info.isDir) {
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
          agentKey: agent.key,
          home,
          agentRoot: root,
          sourceRoot: entry.path,
          sourceDirName: entry.name,
        },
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
      archive: null,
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
        resolved = await FsNative.resolveLocalPath(input);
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
      insertSource(state, source);
      reapArchives();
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
    const kept: LocalSourceRecord[] = [];
    for (const existing of state.sources) {
      if (existing.kind !== "agent") {
        kept.push(existing);
      }
    }
    state.sources = kept;
    for (const source of discovered) {
      insertSource(state, source);
    }
    reapArchives();
    const result = snapshot();
    logDiscovery("scan-agents", result);
    return result;
  }

  async function rescan(): Promise<LocalDiscovery> {
    state.issues = [];
    const folderPaths = state.sources
      .filter((source) => source.kind === "folder")
      .map((source) => source.path);
    // ZIP sources stay in state.sources so their extracted instances stay alive.
    beginRescan(state);
    for (const path of folderPaths) {
      const source = await discoverFolder(path);
      insertSource(state, source);
    }
    try {
      const agents = await resolvedAgents();
      for (const agent of agents) {
        const source = await discoverAgentSource(agent);
        if (source === null) continue;
        insertSource(state, source);
      }
    } catch (error) {
      state.issues.push({ path: homeDirectory(), error: toAppError(error) });
    }
    reapArchives();
    const result = snapshot();
    logDiscovery("rescan", result);
    return result;
  }

  async function discard(): Promise<LocalDiscovery> {
    state.sources = [];
    state.issues = [];
    reapArchives();
    return snapshot();
  }

  function selectedRecords(ids: string[]): LocalCandidateRecord[] {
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
    return selected;
  }

  async function inspectSelected(ids: string[]): Promise<LocalImportInspection> {
    const records = selectedRecords(ids);
    const selected = records.filter((record) => record.recordSource !== null);
    const result: LocalImportInspection = {
      changes: [],
      skillIds: [],
      takeoverRoots: records.flatMap((record) => record.takeover === null ? [] : [record.takeover.agentRoot]),
    };
    if (selected.length === 0) return result;
    const installed = await StoreNative.skills();
    const dataDir = appDataDirectory();
    for (const record of selected) {
      const skill = localSourceSkill(record.recordSource, installed);
      if (skill === undefined) continue;
      result.skillIds.push(skill.id);
      const root = skillRootPath(dataDir, skill.rootRelpath);
      const summary = await readSkillContentSummary(root);
      if (summary === null) throw missingLibraryError(skill.id);
      if (localStateFromBaseline(skill.protectionHash, summary.hash) === "modified") {
        result.changes.push({
          candidate_id: record.candidate.id,
          display_name: skill.displayName,
          skillId: skill.id,
          currentHash: summary.hash,
        });
      }
    }
    return result;
  }

  async function importSelected(
    ids: string[],
    context: OperationContext,
    confirmedLocal: readonly LocalReimportChange[],
  ): Promise<LocalImportReport> {
    const selected = selectedRecords(ids);
    const confirmations = new Map(
      confirmedLocal.map(({ candidate_id, skillId, currentHash }) => [
        candidate_id,
        { skillId, currentHash },
      ]),
    );

    const archivesByCandidateId = new Map<string, ExtractedArchive>();
    for (const source of state.sources) {
      if (source.archive === null) continue;
      for (const record of source.candidates) {
        archivesByCandidateId.set(record.candidate.id, source.archive);
      }
    }
    const selectedArchives = new Set<ExtractedArchive>();
    for (const record of selected) {
      const archive = archivesByCandidateId.get(record.candidate.id);
      if (archive !== undefined) selectedArchives.add(archive);
    }
    for (const archive of selectedArchives) {
      importingArchives.add(archive);
    }
    const report: LocalImportReport = { items: [] };
    try {
      for (let index = 0; index < selected.length; index += 1) {
        const record = selected[index];
        const candidate = record.candidate;
        const total = selected.length;
        const current = index + 1;
        try {
          emitProgress(context, {
            phase: "copying",
            current,
            total,
            detail: candidate.name,
            cancellable: true,
          });
          const staged = await FsNative.stageSkill(
            record.root,
            record.metadata,
            record.recordSource,
            context.id,
            context.onEvent,
          );
          try {
            emitProgress(context, {
              phase: "validating",
              current,
              total,
              detail: candidate.name,
              cancellable: true,
            });
            // Look up any existing library Skill before taking the locks so a
            // local re-import serializes with concurrent deploys of that Skill.
            const installed =
              record.recordSource !== null ? await StoreNative.skills() : [];
            const outcome = await context.runWithWriteLock(
              () =>
                record.takeover !== null && record.recordSource === null
                  ? LibraryNative.commitTakeover(
                      staged,
                      record.takeover,
                      context.id,
                      context.onEvent,
                    )
                  : LibraryNative.commitPrepared(
                      staged,
                      confirmations.get(candidate.id) ?? null,
                      context.id,
                      context.onEvent,
                    ),
              { exclusive: localCommitLockKeys(record.recordSource, installed) },
            );
            const item = localImportItemFromOutcome(candidate, outcome);
            report.items.push(item);
            forgetCandidates(state, new Set([candidate.id]));
            reapArchives();
          } finally {
            staged.dispose();
          }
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
        }
      }
    } finally {
      for (const archive of selectedArchives) {
        importingArchives.delete(archive);
      }
      reapArchives();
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

  return { snapshot, choose, addPaths, scanAgents, rescan, discard, inspectSelected, importSelected };
}

export const localImportSession: LocalImportSession = createLocalImportSession();
