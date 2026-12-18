import { createHash } from "crypto";
import { join } from "path";
import { displayPath, isWindows, pathKey } from "./paths";
import type {
  AppError,
  ImportCandidate,
  ImportCandidateOrigin,
  LocalDiscovery,
  LocalImportSource,
  LocalImportSourceStatus,
  SkillMetadata,
  SkillSource,
  TakeoverOrigin,
} from "./types";

export interface LocalCandidateRecord {
  candidate: ImportCandidate;
  root: string;
  metadata: SkillMetadata;
  recordSource: SkillSource | null;
  takeover: TakeoverOrigin | null;
  archiveId: string | null;
}

export interface LocalSourceRecord {
  id: string;
  path: string;
  kind: "folder" | "zip" | "agent";
  digest: string | null;
  failed: boolean;
  issues: { path: string; error: AppError }[];
  candidates: LocalCandidateRecord[];
}

export interface LocalSessionState {
  sources: LocalSourceRecord[];
  issues: { path: string; error: AppError }[];
}

export function emptyLocalState(): LocalSessionState {
  return { sources: [], issues: [] };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** The stable identifier of one manual folder or ZIP path. */
export function localSourceId(path: string): string {
  const value = displayPath(path);
  return sha256(isWindows ? value.toLowerCase() : value);
}

export function localCandidateId(identity: string, metadata: SkillMetadata): string {
  return sha256(`${identity}\0${metadata.name}\0${metadata.description}`);
}

export function folderCandidateIdentity(root: string): string {
  return localSourceId(root);
}

export function zipCandidateIdentity(
  sourceId: string,
  digest: string,
  relativeRoot: string,
): string {
  return `${sourceId}:${digest}:${relativeRoot}`;
}

function agentIdentity(agentKey: string, root: string): string {
  return `agent\0${agentKey}\0${pathKey(root)}`;
}

export function agentSourceId(agentKey: string, root: string): string {
  return sha256(agentIdentity(agentKey, root));
}

/** Passed to localCandidateId, which hashes it together with the metadata. */
export function agentCandidateIdentity(agentKey: string, root: string): string {
  return agentIdentity(agentKey, root);
}

export function folderRecordSource(candidateRoot: string): SkillSource {
  const path = displayPath(candidateRoot);
  return {
    source_type: "folder",
    source_key: `folder:${pathKey(path)}`,
    path,
  };
}

export function zipRecordSource(zipPath: string, relativeRoot: string): SkillSource {
  const path = displayPath(zipPath);
  return {
    source_type: "zip",
    source_key: `zip:${pathKey(path)}#${relativeRoot}`,
    subpath: relativeRoot,
    path,
  };
}

export function joinRelative(root: string, relativeRoot: string): string {
  if (relativeRoot === "." || relativeRoot === "") {
    return displayPath(root);
  }
  return displayPath(join(root, ...relativeRoot.split("/")));
}

export function folderCandidatePath(sourcePath: string, relativeRoot: string): string {
  return joinRelative(sourcePath, relativeRoot);
}

export function zipCandidatePath(zipPath: string, relativeRoot: string): string {
  return `${displayPath(zipPath)}!/${relativeRoot}`;
}

export function agentCandidatePath(root: string): string {
  return displayPath(root);
}

export function localSourceStatus(source: LocalSourceRecord): LocalImportSourceStatus {
  if (source.failed) return "failed";
  if (source.candidates.length > 0) return "ready";
  if (source.issues.length > 0) return "invalid";
  return "empty";
}

export function localSourceView(source: LocalSourceRecord): LocalImportSource {
  return {
    id: source.id,
    path: source.path,
    kind: source.kind,
    status: localSourceStatus(source),
    candidate_count: source.candidates.length,
  };
}

export function localSnapshot(state: LocalSessionState): LocalDiscovery {
  const seen = new Set<string>();
  const candidates: ImportCandidate[] = [];
  for (const source of state.sources) {
    for (const record of source.candidates) {
      if (seen.has(record.candidate.id)) continue;
      seen.add(record.candidate.id);
      candidates.push(record.candidate);
    }
  }
  return {
    candidates,
    sources: state.sources.map(localSourceView),
    issues: [
      ...state.issues,
      ...state.sources.flatMap((source) => source.issues),
    ],
  };
}

/** Inserts or replaces one source and drops older candidates on the same roots. */
export function insertSource(
  state: LocalSessionState,
  source: LocalSourceRecord,
): LocalCandidateRecord[] {
  const removed: LocalCandidateRecord[] = [];
  const newRoots = new Map<string, string>();
  for (const record of source.candidates) {
    if (!newRoots.has(record.root)) {
      newRoots.set(record.root, record.candidate.id);
    }
  }
  const nextSources: LocalSourceRecord[] = [];
  let replaced = false;
  for (const existing of state.sources) {
    if (existing.id === source.id) {
      removed.push(...existing.candidates);
      nextSources.push(source);
      replaced = true;
      continue;
    }
    const kept: LocalCandidateRecord[] = [];
    for (const record of existing.candidates) {
      const newId = newRoots.get(record.root);
      if (newId !== undefined && newId !== record.candidate.id) {
        removed.push(record);
      } else {
        kept.push(record);
      }
    }
    nextSources.push(
      kept.length === existing.candidates.length ? existing : { ...existing, candidates: kept },
    );
  }
  if (!replaced) {
    nextSources.push(source);
  }
  state.sources = nextSources;
  return removed;
}

/** Removes completed candidates; folder roots stay, empty temporary sources drop. */
export function forgetCandidates(
  state: LocalSessionState,
  ids: ReadonlySet<string>,
): LocalCandidateRecord[] {
  const removed: LocalCandidateRecord[] = [];
  const nextSources: LocalSourceRecord[] = [];
  for (const source of state.sources) {
    const kept: LocalCandidateRecord[] = [];
    let changed = false;
    for (const record of source.candidates) {
      if (ids.has(record.candidate.id)) {
        removed.push(record);
        changed = true;
      } else {
        kept.push(record);
      }
    }
    if (!changed) {
      nextSources.push(source);
      continue;
    }
    const updated: LocalSourceRecord = { ...source, candidates: kept };
    if (
      source.kind === "folder" ||
      kept.length > 0 ||
      source.failed ||
      source.issues.length > 0
    ) {
      nextSources.push(updated);
    }
  }
  state.sources = nextSources;
  return removed;
}

export function makeOrigin(
  kind: ImportCandidateOrigin["kind"],
  sourceId: string,
  label: string,
): ImportCandidateOrigin {
  return { kind, source_id: sourceId, label };
}
