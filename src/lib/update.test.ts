import { expect, test } from "nsh/test";
import { FsNative, SourcesNative, StoreNative } from "skills-manager-nsh-native";
import { checkUpdates } from "./update";
import { cancelledOperationError } from "./queue";
import type { InstalledSkill, OperationContext, OperationEvent } from "./types";

function skill(id: string): InstalledSkill {
  return {
    id, displayName: id, rootRelpath: id, rootKey: id,
    source: { sourceType: "well_known", sourceKey: id, url: `https://example.com/${id}` },
    installedRevision: null, remoteRevision: null, baselineHash: "base", protectionHash: "base",
    currentHash: "base", localState: "clean", updateState: "unknown", updateCheckedAt: null,
    createdAt: 1, updatedAt: 1, lastError: null,
  };
}

test("update checks preserve completed checks and original failures across cancellation", async () => {
  const original = {
    skill: StoreNative.skill, canonicalize: SourcesNative.canonicalize, download: SourcesNative.download,
    summary: FsNative.contentSummary, record: StoreNative.updateUpdateCheck,
  };
  let cancelled = false;
  let mode: "complete" | "failed" | "partial" | "record_cancelled" = "complete";
  const events: OperationEvent[] = [];
  const context: OperationContext = {
    id: "test", onEvent: (event) => events.push(event), isCancelRequested: () => cancelled,
    runWithWriteLock: (section) => section(),
  };
  StoreNative.skill = async (id) => skill(id);
  SourcesNative.canonicalize = async (source) => source;
  SourcesNative.download = async (source) => {
    if (mode === "record_cancelled" || ((mode === "partial" || mode === "failed") && source.sourceKey === "two")) {
      throw { code: "NETWORK", message: "offline", retryable: true };
    }
    return { root: "/staged", relativeRoot: "", revision: "rev", digest: null, source,
      dispose: () => {}, [Symbol.dispose]: () => {} };
  };
  FsNative.contentSummary = async () => ({ hash: "changed", fileCount: 1, totalBytes: 1 });
  StoreNative.updateUpdateCheck = async (_id, _expected, _revision, state) => {
    if (state === "check_failed" && mode !== "failed") {
      cancelled = true;
      if (mode === "record_cancelled") throw cancelledOperationError();
    }
    return true;
  };
  try {
    cancelled = true;
    await expect(checkUpdates(["one"], context)).rejects.toMatchObject({ code: "CANCELLED" });
    cancelled = false;
    const complete = await checkUpdates(["one", "two"], context);
    expect(complete.checked.map((item) => item.id)).toEqual(["one", "two"]);
    expect(complete.failed).toEqual([]);
    expect(complete.cancelled).toBe(false);
    mode = "failed";
    const failed = await checkUpdates(["one", "two", "three"], context);
    expect(failed.checked.map((item) => item.id)).toEqual(["one", "three"]);
    expect(failed.failed.map((item) => item.id)).toEqual(["two"]);
    expect(failed.cancelled).toBe(false);
    mode = "partial";
    const partial = await checkUpdates(["one", "two", "three"], context);
    expect(partial.checked.map((item) => item.id)).toEqual(["one"]);
    expect(partial.failed.map((item) => [item.id, item.error.code])).toEqual([["two", "NETWORK"]]);
    expect(partial.cancelled).toBe(true);
    cancelled = false;
    mode = "record_cancelled";
    const recordCancelled = await checkUpdates(["one"], context);
    expect(recordCancelled.checked).toEqual([]);
    expect(recordCancelled.failed.map((item) => [item.id, item.error.code])).toEqual([["one", "NETWORK"]]);
    expect(recordCancelled.cancelled).toBe(true);
    expect(events.filter((event) => event.type === "library-metadata-changed").length).toBe(3);
  } finally {
    StoreNative.skill = original.skill;
    SourcesNative.canonicalize = original.canonicalize;
    SourcesNative.download = original.download;
    FsNative.contentSummary = original.summary;
    StoreNative.updateUpdateCheck = original.record;
  }
});
