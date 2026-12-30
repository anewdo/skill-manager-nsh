import { computed, signal } from "nsh";
import { toAppError } from "../../lib/errors";
import { agentKeysForSkills, agentKeysForTargets } from "../../lib/deploy";
import { localImportSession, type LocalImportInspection } from "../../lib/local-import";
import type {
  ImportCandidate,
  LocalDiscovery,
  LocalImportReport,
  OperationSnapshot,
} from "../../lib/types";
import type { AppStore } from "../../store";
import { groupCandidates, localImportRows, summarizeImport } from "./import-model";
import { createUrlImportController } from "./url-import-controller";

export type MarketplaceTab = "square" | "local" | "url";

export type ImportController = ReturnType<typeof createImportController>;

function everySelected(
  candidates: readonly ImportCandidate[],
  selected: ReadonlySet<string>,
): boolean {
  return candidates.length > 0 && candidates.every((candidate) => selected.has(candidate.id));
}

function someSelected(
  candidates: readonly ImportCandidate[],
  selected: ReadonlySet<string>,
): boolean {
  return (
    !everySelected(candidates, selected) &&
    candidates.some((candidate) => selected.has(candidate.id))
  );
}

function removeFromSelection(selected: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(selected);
  next.delete(id);
  return next;
}

function addToSelection(selected: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(selected);
  next.add(id);
  return next;
}

/** The page's tab and the discovery state of each import tab. */
export function createImportController(store: AppStore) {
  const text = store.text;
  const tab = signal<MarketplaceTab>("square");

  const localDiscovery = signal<LocalDiscovery>({ candidates: [], sources: [], issues: [] });
  const localSelectedIds = signal<ReadonlySet<string>>(new Set<string>());
  const localCandidates = computed(() => localDiscovery().candidates);
  const localLoading = signal(false);
  const localChecking = signal(false);
  const localReimport = signal<({ candidates: ImportCandidate[] } & LocalImportInspection) | null>(null);
  const localPendingId = signal<string | null>(null);
  const localBusy = computed(
    () => localLoading() || localChecking() || localReimport() !== null || localPendingId() !== null,
  );
  const localReport = signal<LocalImportReport | null>(null);
  const localReportOpen = signal(false);
  let agentPathsScanned = false;
  const localSummary = computed(() => {
    const report = localReport();
    return report === null ? null : summarizeImport(report, text);
  });
  const localFailures = computed(() => {
    const report = localReport();
    if (report === null) return [];
    return report.items
      .filter((item) => item.status === "failed")
      .map((item) => ({
        id: item.candidate_id,
        name: item.name,
        reason:
          item.error === null ? text("operation.failed") : store.errorText(item.error),
      }));
  });
  const localHasZip = computed(() => localDiscovery().sources.some((source) => source.kind === "zip"));
  const localSelected = computed(
    () => localCandidates().filter((candidate) => localSelectedIds().has(candidate.id)).length,
  );
  const localAllSelected = computed(() => everySelected(localCandidates(), localSelectedIds()));
  const localSomeSelected = computed(() => someSelected(localCandidates(), localSelectedIds()));
  const localGroups = computed(() => groupCandidates(localCandidates(), text));
  const collapsedGroups = signal<ReadonlySet<string>>(new Set<string>());
  const localRows = computed(() => localImportRows(localGroups(), localDiscovery()));

  function selectTab(next: MarketplaceTab): void {
    tab.set(next);
    if (next === "local" && !agentPathsScanned) {
      agentPathsScanned = true;
      void discoverLocal(() => localImportSession.scanAgents(), false);
    }
  }

  async function discoverLocal(
    work: () => Promise<LocalDiscovery | null>,
    reset = false,
  ): Promise<void> {
    if (localBusy()) return;
    localLoading.set(true);
    try {
      const result = await work();
      if (result === null) return;
      localDiscovery.set(result);
      const valid = new Set(result.candidates.map((candidate) => candidate.id));
      localSelectedIds.set(
        reset ? new Set<string>() : new Set([...localSelectedIds()].filter((id) => valid.has(id))),
      );
      localReport.set(null);
    } catch (error) {
      store.notify("error", store.errorText(toAppError(error)));
    } finally {
      localLoading.set(false);
    }
  }

  function chooseFolder(): void {
    void discoverLocal(() => localImportSession.choose("folder"));
  }

  function chooseZip(): void {
    void discoverLocal(() => localImportSession.choose("zip"));
  }

  function dropLocal(paths: string[]): void {
    void discoverLocal(() => localImportSession.addPaths(paths));
  }

  function rescanLocal(): void {
    void discoverLocal(() => localImportSession.rescan(), true);
  }

  function discardLocal(): void {
    void discoverLocal(() => localImportSession.discard(), true);
  }

  function toggleLocal(id: string, checked: boolean): void {
    if (localBusy()) return;
    localSelectedIds.set(
      checked
        ? addToSelection(localSelectedIds(), id)
        : removeFromSelection(localSelectedIds(), id),
    );
  }

  function toggleAllLocal(checked: boolean): void {
    if (localBusy()) return;
    localSelectedIds.set(
      checked ? new Set(localCandidates().map((candidate) => candidate.id)) : new Set<string>(),
    );
  }

  function toggleGroup(key: string): void {
    const next = new Set(collapsedGroups());
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    collapsedGroups.set(next);
  }

  let submitted: ImportCandidate[] = [];

  async function settleLocal(snapshot: OperationSnapshot): Promise<void> {
    const report: LocalImportReport = (snapshot.result as LocalImportReport | null) ?? {
      items: submitted.map((candidate) => ({
        candidate_id: candidate.id,
        name: candidate.name,
        path: candidate.path,
        status: snapshot.state === "cancelled" ? "cancelled" : "failed",
        skill: null,
        error: snapshot.error,
      })),
    };
    localReport.set(report);
    localSelectedIds.set(new Set<string>());
    store.notify(
      report.items.some((item) => item.status === "failed")
        ? "warning"
        : report.items.some((item) => item.status === "cancelled") ? "info" : "success",
      summarizeImport(report, text),
    );
    for (const item of report.items) {
      if (item.copy_failures && item.copy_failures.length > 0 && item.skill) {
        store.notify(
          "warning",
          text("library.notice.updatedCopiesFailed", {
            paths: item.copy_failures.map((failure) => failure.path).join(", "),
          }),
        );
      }
      if (item.unmanaged_copy && item.skill) {
        store.notify(
          "info",
          text("install.unmanagedCopy", {
            copy: item.unmanaged_copy,
            installed: item.skill.rootRelpath,
          }),
        );
      }
    }
    try {
      localDiscovery.set(localImportSession.snapshot());
      await store.refreshSkills();
    } catch (error) {
      store.notify("error", store.errorText(toAppError(error)));
    } finally {
      submitted = [];
      localPendingId.set(null);
    }
  }

  function cancelLocal(): void {
    const id = localPendingId();
    if (id !== null) store.cancelOperation(id);
  }

  function startLocalImport(
    candidates: ImportCandidate[],
    inspection: LocalImportInspection,
  ): void {
    submitted = candidates;
    const ids = submitted.map((candidate) => candidate.id);
    localReport.set(null);
    localPendingId.set(
      store.startOperation({
        kind: "import_local",
        deploymentAgentKeys: [
          ...agentKeysForSkills(store.deployments(), inspection.skillIds),
          ...agentKeysForTargets(store.agents(), inspection.takeoverRoots.map((rootPath) => ({
            rootPath,
            projectRoot: null,
          }))),
        ],
        run: (task) => localImportSession.importSelected(ids, task, inspection.changes),
        onTerminal: (snapshot) => void settleLocal(snapshot),
      }),
    );
  }

  async function importLocalSelected(): Promise<void> {
    if (localBusy() || localSelected() === 0) return;
    const candidates = localCandidates().filter((candidate) => localSelectedIds().has(candidate.id));
    localChecking.set(true);
    try {
      const inspection = await localImportSession.inspectSelected(
        candidates.map((candidate) => candidate.id),
      );
      if (inspection.changes.length > 0) {
        localReimport.set({ candidates, ...inspection });
      } else {
        startLocalImport(candidates, inspection);
      }
    } catch (error) {
      store.notify("error", store.errorText(toAppError(error)));
    } finally {
      localChecking.set(false);
    }
  }

  function closeLocalReimport(): void {
    localReimport.set(null);
  }

  function confirmLocalReimport(): void {
    const confirmation = localReimport();
    if (confirmation === null) return;
    localReimport.set(null);
    startLocalImport(confirmation.candidates, confirmation);
  }

  return {
    url: createUrlImportController(store),
    tab,
    selectTab,
    localCandidates,
    localDiscovery,
    localLoading,
    localChecking,
    localReimport,
    localBusy,
    localPendingId,
    localReport,
    localReportOpen,
    localSummary,
    localFailures,
    localHasZip,
    localRows,
    localSelectedIds,
    localSelected,
    localAllSelected,
    localSomeSelected,
    localGroups,
    collapsedGroups,
    toggleGroup,
    rescanLocal,
    chooseFolder,
    chooseZip,
    dropLocal,
    discardLocal,
    cancelLocal,
    toggleLocal,
    toggleAllLocal,
    importLocalSelected,
    closeLocalReimport,
    confirmLocalReimport,
  };
}
