import { expect, test } from "nsh/test";
import { isWindows } from "./paths";
import {
  emptyLocalState,
  folderRecordSource,
  forgetCandidates,
  insertSource,
  localSnapshot,
  localSourceId,
  localSourceStatus,
  makeOrigin,
  zipRecordSource,
  type LocalCandidateRecord,
  type LocalSourceRecord,
} from "./local-import-model";
import type { SkillMetadata } from "./types";

function candidateRecord(
  id: string,
  root: string,
  metadata: SkillMetadata,
  archiveId: string | null = null,
): LocalCandidateRecord {
  return {
    candidate: {
      id,
      name: metadata.name,
      description: metadata.description,
      origin: makeOrigin("folder", "source-1", "C:\\skills"),
      path: root,
    },
    root,
    metadata,
    recordSource: folderRecordSource(root),
    takeover: null,
    archiveId,
  };
}

function sourceRecord(
  id: string,
  kind: "folder" | "zip" | "agent",
  candidates: LocalCandidateRecord[],
  issues: LocalSourceRecord["issues"] = [],
): LocalSourceRecord {
  return {
    id,
    path: `C:\\sources\\${id}`,
    kind,
    digest: kind === "zip" ? "digest" : null,
    failed: false,
    issues,
    candidates,
  };
}

test("source ids distinguish paths and fold case only on Windows", () => {
  const upper = localSourceId("C:\\Skills\\Demo");
  const lower = localSourceId("C:\\skills\\demo");
  if (isWindows) {
    expect(upper).toBe(lower);
  } else {
    expect(upper).not.toBe(lower);
  }
  expect(localSourceId("C:\\Skills\\Demo")).toBe(upper);
});

test("record sources keep unique keys for nested folders and zip entries", () => {
  const folder = folderRecordSource("C:\\skills\\alpha");
  expect(folder.source_type).toBe("folder");
  expect(folder.path).toBe("C:\\skills\\alpha");
  expect(folder.source_key).toContain("folder:");
  expect(folder.subpath).toBeUndefined();

  const zip = zipRecordSource("C:\\archives\\pack.zip", "skills/beta");
  expect(zip.source_type).toBe("zip");
  expect(zip.path).toBe("C:\\archives\\pack.zip");
  expect(zip.subpath).toBe("skills/beta");
  expect(zip.source_key.startsWith("zip:")).toBe(true);
  expect(zip.source_key.endsWith("#skills/beta")).toBe(true);

  const rootZip = zipRecordSource("C:\\archives\\pack.zip", ".");
  expect(rootZip.subpath).toBe(".");
  expect(rootZip.source_key.endsWith("#.")).toBe(true);
});

test("inserting overlapping roots drops older candidates and keeps source order", () => {
  const state = emptyLocalState();
  const metadata = { name: "demo", description: "first" };
  const folderCandidate = candidateRecord("candidate-a", "C:\\shared\\demo", metadata);
  const folderSource = sourceRecord("folder-source", "folder", [folderCandidate]);
  const agentCandidate = candidateRecord("candidate-b", "C:\\shared\\demo", metadata);
  const agentSource = sourceRecord("agent-source", "agent", [agentCandidate]);
  state.sources.push(folderSource);

  const removed = insertSource(state, agentSource);
  expect(removed.map((record) => record.candidate.id)).toEqual(["candidate-a"]);
  expect(state.sources.map((source) => source.id)).toEqual(["folder-source", "agent-source"]);
  expect(localSourceStatus(state.sources[0])).toBe("empty");
  expect(localSnapshot(state).candidates.map((candidate) => candidate.id)).toEqual([
    "candidate-b",
  ]);
});

test("replacing one source keeps its slot and reports old candidates", () => {
  const state = emptyLocalState();
  const metadata = { name: "demo", description: "first" };
  const first = sourceRecord("folder-source", "folder", [
    candidateRecord("candidate-old", "C:\\skills\\a", metadata),
  ]);
  const other = sourceRecord("zip-source", "zip", [
    candidateRecord("candidate-zip", "C:\\temp\\b", metadata, "archive-1"),
  ]);
  state.sources.push(first, other);

  const replacement = sourceRecord("folder-source", "folder", [
    candidateRecord("candidate-new", "C:\\skills\\a", metadata),
  ]);
  const removed = insertSource(state, replacement);
  expect(removed.map((record) => record.candidate.id)).toEqual(["candidate-old"]);
  expect(state.sources.map((source) => source.id)).toEqual(["folder-source", "zip-source"]);
  expect(localSnapshot(state).candidates.map((candidate) => candidate.id)).toEqual([
    "candidate-new",
    "candidate-zip",
  ]);
});

test("snapshot statuses, dedupe and issue ordering match the session model", () => {
  const state = emptyLocalState();
  const metadata = { name: "demo", description: "first" };
  const duplicate = candidateRecord("same-id", "C:\\skills\\a", metadata);
  const invalidError = { code: "INVALID_SKILL" as const, message: "bad", retryable: false };
  const failedError = { code: "IO" as const, message: "missing", retryable: false };
  state.issues.push({ path: "relative", error: failedError });
  state.sources.push(
    sourceRecord("ready", "folder", [duplicate, duplicate]),
    sourceRecord("empty", "folder", []),
    sourceRecord("invalid", "zip", [], [{ path: "C:\\x.zip!/bad", error: invalidError }]),
    { ...sourceRecord("failed", "agent", []), failed: true, issues: [{ path: "C:\\agents", error: failedError }] },
  );

  const snapshot = localSnapshot(state);
  expect(snapshot.sources.map((source) => source.status)).toEqual([
    "ready",
    "empty",
    "invalid",
    "failed",
  ]);
  expect(snapshot.candidates.map((candidate) => candidate.id)).toEqual(["same-id"]);
  expect(snapshot.issues.map((issue) => issue.path)).toEqual([
    "relative",
    "C:\\x.zip!/bad",
    "C:\\agents",
  ]);
});

test("forget keeps folder roots, drops spent temporary sources and reports archives", () => {
  const state = emptyLocalState();
  const metadata = { name: "demo", description: "first" };
  const folderCandidate = candidateRecord("folder-candidate", "C:\\skills\\a", metadata);
  const zipCandidate = candidateRecord("zip-candidate", "C:\\temp\\b", metadata, "archive-1");
  const agentCandidate = candidateRecord("agent-candidate", "C:\\agents\\c", metadata);
  const invalidError = { code: "INVALID_SKILL" as const, message: "bad", retryable: false };
  state.sources.push(
    sourceRecord("folder-source", "folder", [folderCandidate]),
    sourceRecord("zip-source", "zip", [zipCandidate]),
    sourceRecord("agent-source", "agent", [agentCandidate]),
    sourceRecord("invalid-zip", "zip", [], [{ path: "C:\\bad.zip!/x", error: invalidError }]),
  );

  const removed = forgetCandidates(
    state,
    new Set(["folder-candidate", "zip-candidate", "agent-candidate"]),
  );
  expect(removed.map((record) => record.archiveId)).toEqual([null, "archive-1", null]);
  expect(state.sources.map((source) => source.id)).toEqual([
    "folder-source",
    "invalid-zip",
  ]);
  expect(localSourceStatus(state.sources[0])).toBe("empty");
  expect(localSourceStatus(state.sources[1])).toBe("invalid");
});
