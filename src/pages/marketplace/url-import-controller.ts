import { reportImport } from "./import-feedback";
import { computed, signal } from "nsh";
import { toAppError } from "../../lib/errors";
import { urlImportSession } from "../../lib/url-import";
import type { AppError, LocalImportReport, OperationTerminal, UrlCandidate, UrlDiscovery } from "../../lib/types";
import type { AppStore } from "../../store";
import { settledImport } from "./import-model";

export type UrlImportController = ReturnType<typeof createUrlImportController>;

export function createUrlImportController(store: AppStore) {
  const query = signal("");
  const discovery = signal<UrlDiscovery | null>(null);
  const selectedIds = signal<ReadonlySet<string>>(new Set<string>());
  const loading = signal(false);
  const error = signal<AppError | null>(null);
  const pendingId = signal<string | null>(null);
  const candidates = computed(() => discovery()?.candidates ?? []);
  const selected = computed(() => candidates().filter((candidate) => selectedIds().has(candidate.id)));
  const allSelected = computed(() => candidates().length > 0 && selected().length === candidates().length);
  const someSelected = computed(() => selected().length > 0 && !allSelected());
  const busy = computed(() => loading() || pendingId() !== null);
  let sequence = 0;
  let submitted: UrlCandidate[] = [];
  let invalidation: Promise<void> = Promise.resolve();

  function editQuery(value: string): void {
    if (pendingId() !== null) return;
    sequence += 1;
    query.set(value);
    discovery.set(null);
    selectedIds.set(new Set<string>());
    loading.set(false);
    error.set(null);
    invalidation = urlImportSession.discard();
    void invalidation.catch((failure) => {
      const message = store.errorText(toAppError(failure));
      store.notify({ tone: "error", title: store.text("operation.kind.import_url"), message });
    });
  }

  async function discover(): Promise<void> {
    if (pendingId() !== null || query().trim() === "") return;
    const request = ++sequence;
    const input = query().trim();
    discovery.set(null);
    selectedIds.set(new Set<string>());
    error.set(null);
    loading.set(true);
    try {
      await invalidation;
      if (request !== sequence) return;
      const result = await urlImportSession.discover(input);
      if (request === sequence) discovery.set(result);
    } catch (failure) {
      if (request === sequence) error.set(toAppError(failure));
    } finally {
      if (request === sequence) loading.set(false);
    }
  }

  function toggle(id: string, checked: boolean): void {
    if (busy()) return;
    const next = new Set(selectedIds());
    if (checked) next.add(id); else next.delete(id);
    selectedIds.set(next);
  }

  function toggleAll(checked: boolean): void {
    if (busy()) return;
    selectedIds.set(new Set(checked ? candidates().map((candidate) => candidate.id) : []));
  }

  function settle(snapshot: OperationTerminal<LocalImportReport>): void {
    const result = settledImport(snapshot, submitted);
    selectedIds.set(new Set<string>());
    reportImport(result, store, "import_url");
    discovery.set(urlImportSession.snapshot());
    submitted = [];
    pendingId.set(null);
  }

  function importSelected(): void {
    const session = discovery();
    if (busy() || session === null || selected().length === 0) return;
    submitted = selected();
    const ids = submitted.map((candidate) => candidate.id);
    pendingId.set(
      store.startOperation({
        kind: "import_url",
        run: (task) => urlImportSession.importSelected(session.session_id, ids, task),
        onTerminal: settle,
      }),
    );
  }

  return { query, discovery, candidates, selectedIds, selected, allSelected, someSelected, loading,
    error, pendingId, busy, editQuery, discover, toggle, toggleAll, importSelected };
}
