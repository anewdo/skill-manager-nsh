import { cleanup, computed, effect, signal } from "nsh";
import * as api from "../../lib/api";
import { toAppError } from "../../lib/errors";
import type {
  AgentDirectoryEntry,
  AgentDirectorySnapshot,
  AgentSkillPreview,
  AppError,
} from "../../lib/types";
import type { AppStore } from "../../store";
import {
  agentByKey,
  applySnapshot,
  filterEntries,
  type AgentScans,
} from "./model";

export type AgentsController = ReturnType<typeof createAgentsController>;

/**
 * The Agents page observes one Agent's main Skills directory. Snapshots stay
 * keyed by Agent, so a slow scan finishes into the Agent that started it and
 * leaves every other Agent's result untouched.
 */
export function createAgentsController(store: AppStore) {
  const text = store.text;

  const query = signal("");
  const scans = signal<AgentScans>({});
  const scanning = signal<ReadonlySet<string>>(new Set());
  const sequences = new Map<string, number>();

  const previewEntry = signal<AgentDirectoryEntry | null>(null);
  const previewOpen = signal(false);
  const preview = signal<AgentSkillPreview | null>(null);
  const previewLoading = signal(false);
  const previewError = signal<AppError | null>(null);
  let previewSequence = 0;

  const agent = computed(() => agentByKey(store.agents(), store.selectedAgentKey()));
  const snapshot = computed<AgentDirectorySnapshot | null>(() => {
    const key = store.selectedAgentKey();
    return key === null ? null : (scans()[key] ?? null);
  });
  const entries = computed(() => snapshot()?.entries ?? []);
  const filtered = computed(() => filterEntries(entries(), query()));
  const busy = computed(() => {
    const key = store.selectedAgentKey();
    return key !== null && scanning().has(key);
  });

  function setScanning(key: string, active: boolean): void {
    const next = new Set(scanning());
    if (active) {
      next.add(key);
    } else {
      next.delete(key);
    }
    scanning.set(next);
  }

  async function scan(key: string): Promise<void> {
    const request = (sequences.get(key) ?? 0) + 1;
    sequences.set(key, request);
    setScanning(key, true);
    try {
      const result = await api.agentDirectory(key);
      if (sequences.get(key) === request) {
        scans.set(applySnapshot(scans(), result));
      }
    } catch (error) {
      if (sequences.get(key) === request) {
        store.notify(
          "error",
          `${text("agents.scanFailed")}: ${store.errorText(toAppError(error))}`,
        );
      }
    } finally {
      if (sequences.get(key) === request) {
        setScanning(key, false);
      }
    }
  }

  /** Re-reads detection and the shown Agent's directory. */
  function refresh(): void {
    void store.refreshAgents();
    const key = store.selectedAgentKey();
    if (key !== null) {
      void scan(key);
    }
  }

  /** Reads one entry's SKILL.md only after the user opens its preview. */
  async function openPreview(entry: AgentDirectoryEntry): Promise<void> {
    const key = store.selectedAgentKey();
    if (key === null || !entry.previewable) {
      return;
    }
    const request = ++previewSequence;
    previewEntry.set(entry);
    previewOpen.set(true);
    preview.set(null);
    previewError.set(null);
    previewLoading.set(true);
    try {
      const result = await api.agentSkillPreview(key, entry.path);
      if (request === previewSequence) {
        preview.set(result);
      }
    } catch (error) {
      if (request === previewSequence) {
        previewError.set(toAppError(error));
      }
    } finally {
      if (request === previewSequence) {
        previewLoading.set(false);
      }
    }
  }

  function closePreview(): void {
    previewSequence += 1;
    previewLoading.set(false);
    previewOpen.set(false);
  }

  /** Drops what the preview showed, once the dialog has finished closing. */
  function previewClosed(): void {
    if (!previewOpen()) {
      previewEntry.set(null);
      preview.set(null);
      previewError.set(null);
      previewLoading.set(false);
    }
  }

  function retryPreview(): void {
    const entry = previewEntry();
    if (entry !== null) {
      void openPreview(entry);
    }
  }

  // The chosen Agent is observed the first time it is shown and after every
  // switch. Its earlier snapshot stays until the new scan arrives.
  let shownAgentKey: string | null = null;
  effect(() => {
    const current = agent();
    if (current === null) {
      return;
    }
    if (shownAgentKey !== current.key) {
      shownAgentKey = current.key;
      closePreview();
    }
    if (scans()[current.key] === undefined && !scanning().has(current.key)) {
      void scan(current.key);
    }
  });

  cleanup(() => {
    previewSequence += 1;
  });

  return {
    query,
    agent,
    snapshot,
    entries,
    filtered,
    busy,
    refresh,
    previewEntry,
    previewOpen,
    preview,
    previewLoading,
    previewError,
    openPreview,
    closePreview,
    previewClosed,
    retryPreview,
  };
}
