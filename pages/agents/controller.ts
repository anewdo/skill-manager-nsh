import { cleanup, computed, effect, signal, type Signal, untracked } from "nsh";
import * as api from "../../lib/api";
import { previewAgentSkill, scanAgentDirectory } from "../../lib/agents";
import { loadDeploymentDrawer } from "../../lib/deploy";
import { appError, toAppError } from "../../lib/errors";
import type {
  AgentDirectoryEntry,
  AgentDirectorySnapshot,
  AgentSkillPreview,
  AppError,
  DeployMode,
  DeploymentCandidate,
  DeploymentDrawer,
  DeploymentOutcome,
  OperationSnapshot,
} from "../../lib/types";
import type { AppStore } from "../../store";
import {
  agentByKey,
  applySnapshot,
  countSkills,
  filterEntries,
  type AgentScans,
} from "./model";
import {
  applyOutcome,
  candidateKey,
  clearAgentOptimistic,
  clearOptimistic,
  effectiveMode,
  filterCandidates,
  rowsFor,
  setModeOverride,
  setOptimistic,
  switchState,
} from "./deployment";

export type AgentsController = ReturnType<typeof createAgentsController>;

interface DeploymentRequest {
  agentKey: string;
  rowKey: string;
  name: string;
  next: boolean;
}

function setKeyActive(
  state: Signal<ReadonlySet<string>>,
  key: string,
  active: boolean,
): void {
  const next = new Set(state());
  if (active) {
    next.add(key);
  } else {
    next.delete(key);
  }
  state.set(next);
}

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
  let dataDir: string | null = null;

  async function resolveDataDir(): Promise<string> {
    if (dataDir === null) {
      dataDir = await api.dataDirectory();
    }
    return dataDir;
  }

  const drawerOpen = signal(false);
  const drawerKey = signal<string | null>(null);
  const drawers = signal<Readonly<Record<string, DeploymentDrawer>>>({});
  const drawerLoading = signal<ReadonlySet<string>>(new Set());
  const drawerQuery = signal("");
  /** A row's own value while its write is on the local lane. */
  const optimistic = signal<Readonly<Record<string, boolean>>>({});
  /** A row's chosen deployment mode, before or while it is deployed. */
  const modeOverrides = signal<Readonly<Record<string, DeployMode>>>({});
  const deployPending = signal<ReadonlySet<string>>(new Set());
  const deploymentOperations = signal<Readonly<Record<string, DeploymentRequest>>>({});
  const drawerSequences = new Map<string, number>();

  const agent = computed(() => agentByKey(store.agents(), store.selectedAgentKey()));
  const snapshot = computed<AgentDirectorySnapshot | null>(() => {
    const key = store.selectedAgentKey();
    return key === null ? null : (scans()[key] ?? null);
  });
  const entries = computed(() => snapshot()?.entries ?? []);
  const filtered = computed(() => filterEntries(entries(), query()));
  const skillSummary = computed(() => countSkills(entries()));
  const busy = computed(() => {
    const key = store.selectedAgentKey();
    return key !== null && scanning().has(key);
  });
  const drawer = computed<DeploymentDrawer | null>(() => {
    const key = drawerKey();
    return key === null ? null : (drawers()[key] ?? null);
  });
  const drawerCandidates = computed(() => drawer()?.candidates ?? []);
  const deployFiltered = computed(() => filterCandidates(drawerCandidates(), drawerQuery()));
  const drawerBusy = computed(() => {
    const key = drawerKey();
    return key === null ? false : drawerLoading().has(key);
  });
  const defaultDeployMode = () => store.settings()?.deploy_mode ?? "link";
  const deployRows = computed(() => {
    const key = drawerKey();
    if (key === null) {
      return [];
    }
    return rowsFor(
      deployFiltered(),
      key,
      optimistic(),
      modeOverrides(),
      deployPending(),
      drawer()?.paused === true,
      defaultDeployMode(),
    );
  });

  async function scan(key: string): Promise<void> {
    const request = (sequences.get(key) ?? 0) + 1;
    sequences.set(key, request);
    setKeyActive(scanning, key, true);
    try {
      const target = agentByKey(store.agents(), key);
      if (target === null) {
        throw appError("NOT_FOUND", `unknown agent: ${key}`);
      }
      const result = await scanAgentDirectory({
        agent: target,
        skills: store.skills(),
        dataDir: await resolveDataDir(),
      });
      if (sequences.get(key) === request) {
        scans.set(applySnapshot(scans(), result));
      }
    } catch (error) {
      if (sequences.get(key) === request && agentByKey(store.agents(), key) !== null) {
        store.notify(
          "error",
          `${text("agents.scanFailed")}: ${store.errorText(toAppError(error))}`,
        );
      }
    } finally {
      if (sequences.get(key) === request) {
        setKeyActive(scanning, key, false);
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

  /** Reads the library and this Agent's target; never used as write authority. */
  async function loadDrawer(key: string): Promise<void> {
    const request = (drawerSequences.get(key) ?? 0) + 1;
    drawerSequences.set(key, request);
    setKeyActive(drawerLoading, key, true);
    try {
      const target = agentByKey(store.agents(), key);
      if (target === null) {
        throw appError("NOT_FOUND", `unknown agent: ${key}`);
      }
      const result = await loadDeploymentDrawer({
        agent: target,
        dataDir: await resolveDataDir(),
      });
      if (drawerSequences.get(key) !== request) {
        return;
      }
      drawers.set({ ...drawers(), [key]: result });
      optimistic.set(clearAgentOptimistic(optimistic(), key, deployPending()));
    } catch (error) {
      if (drawerSequences.get(key) === request && agentByKey(store.agents(), key) !== null) {
        store.notify(
          "error",
          `${text("agents.deploy.loadFailed")}: ${store.errorText(toAppError(error))}`,
        );
      }
    } finally {
      if (drawerSequences.get(key) === request) {
        setKeyActive(drawerLoading, key, false);
      }
    }
  }

  function openDrawer(): void {
    const key = store.selectedAgentKey();
    if (key === null) {
      return;
    }
    drawerKey.set(key);
    drawerQuery.set("");
    drawerOpen.set(true);
    void loadDrawer(key);
  }

  function closeDrawer(): void {
    drawerOpen.set(false);
  }

  /** Re-reads the library and the target after the user tidied the folder. */
  function refreshDrawer(): void {
    const key = drawerKey();
    if (key !== null) {
      void loadDrawer(key);
    }
  }

  /** The paths an error names: a single `path` or a list of `paths`. */
  function failurePaths(error: AppError): string[] {
    const details = error.details as {
      path?: unknown;
      paths?: unknown;
      failures?: unknown;
    } | null;
    if (details === null || typeof details !== "object") {
      return [];
    }
    if (Array.isArray(details.paths)) {
      return details.paths.filter((path): path is string => typeof path === "string");
    }
    if (typeof details.path === "string") {
      return [details.path];
    }
    return [];
  }

  function deployFailureMessage(error: AppError): string {
    const reason =
      error.details !== null && typeof error.details === "object"
        ? (error.details as { reason?: unknown }).reason
        : undefined;
    switch (reason) {
      case "copy_modified":
        return text("agents.deploy.copyModified");
      case "name_conflict":
      case "name_taken":
      case "file_conflict":
      case "foreign_link":
      case "dangling_link":
      case "special_file":
        return text("agents.deploy.nameConflict");
      case "mode_conflict":
        return text("agents.deploy.modeConflict");
      case "deployment_paused":
        return text("agents.deploy.paused");
      case "baseline_missing":
      case "unreadable":
      case "skill_unreadable":
        return text("agents.deploy.unreadable");
      case "skill_missing":
        return text("agents.deploy.skillMissing");
      case "skill_invalid":
        return text("agents.deploy.skillInvalid");
      case "publish_failed":
      case "remove_failed":
        return text("agents.deploy.writeFailed");
      case "recovery_failed":
        return text("agents.deploy.recoveryFailed", { paths: failurePaths(error).join("、") });
      default:
        return store.errorText(error);
    }
  }

  function applyDrawerOutcome(key: string, outcome: DeploymentOutcome): void {
    const current = drawers()[key];
    if (current === undefined) {
      return;
    }
    drawers.set({
      ...drawers(),
      [key]: { ...current, candidates: applyOutcome(current.candidates, outcome) },
    });
  }

  /** Re-reads everything a refused deployment may have left stale. */
  function refreshFailedDeployment(agentKey: string): void {
    void store.refreshAgents();
    void scan(agentKey);
    void loadDrawer(agentKey);
  }

  function reportDeploymentFailure(agentKey: string, failure: AppError): void {
    const reason =
      failure.details !== null && typeof failure.details === "object"
        ? (failure.details as { reason?: unknown }).reason
        : undefined;
    if (reason === "link_failed") {
      store.notify("error", text("agents.deploy.linkFailed"));
    } else if (failure.code === "NOT_FOUND") {
      // The row named a Skill the library no longer has. The drawer is read
      // again below, so it redraws with what the library actually holds.
      void store.refreshSkills();
    } else {
      store.notify("error", deployFailureMessage(failure));
    }
    refreshFailedDeployment(agentKey);
  }

  /** Settles the captured request even if the user opened another Agent. */
  function settleDeployment(
    operationId: string,
    request: DeploymentRequest,
    snapshot: OperationSnapshot,
  ): void {
    const remaining = { ...deploymentOperations() };
    delete remaining[operationId];
    deploymentOperations.set(remaining);
    setKeyActive(deployPending, request.rowKey, false);
    optimistic.set(clearOptimistic(optimistic(), request.rowKey));

    if (snapshot.state === "cancelled") {
      store.notify("info", text("agents.deploy.cancelled"));
      void loadDrawer(request.agentKey);
      return;
    }
    if (snapshot.state === "failed") {
      if (snapshot.error === null) {
        store.notify("error", text("agents.deploy.writeFailed"));
        refreshFailedDeployment(request.agentKey);
      } else {
        reportDeploymentFailure(request.agentKey, snapshot.error);
      }
      return;
    }

    const outcome = snapshot.result as DeploymentOutcome | null;
    if (outcome === null) {
      store.notify("error", text("agents.deploy.writeFailed"));
      refreshFailedDeployment(request.agentKey);
      return;
    }
    applyDrawerOutcome(request.agentKey, outcome);
    if (outcome.mode !== undefined) {
      // Retracting keeps the mode it was deployed with as the row's choice.
      modeOverrides.set(setModeOverride(modeOverrides(), request.rowKey, outcome.mode));
    }
    store.notify(
      "success",
      request.next
        ? text("agents.deploy.added", { name: request.name })
        : text("agents.deploy.removed", { name: request.name }),
    );
    if (outcome.warning !== undefined) {
      store.notify(
        "warning",
        outcome.warning === "backup_cleanup_failed"
          ? text("agents.deploy.cleanupFailed", { path: outcome.warning_path ?? "" })
          : outcome.warning,
      );
    }
    // A committed change broadcasts deployment-changed, which refreshes the
    // page, the drawer and the library summary. One that changed nothing has
    // no event, so its row is reconciled here.
    if (!outcome.changed) {
      void loadDrawer(request.agentKey);
    }
  }

  /** Reads the row's current candidate from the drawer rather than a row closure. */
  function currentCandidate(agentKey: string, skillId: string): DeploymentCandidate | null {
    const current = drawers()[agentKey];
    if (current === undefined) {
      return null;
    }
    return current.candidates.find((candidate) => candidate.skill_id === skillId) ?? null;
  }

  /** Flips one switch and lets the shared operation indicator track the write. */
  function toggleDeployment(candidate: DeploymentCandidate, next: boolean): void {
    const agentKey = drawerKey();
    if (agentKey === null) {
      return;
    }
    const fresh = currentCandidate(agentKey, candidate.skill_id) ?? candidate;
    const key = candidateKey(agentKey, fresh.skill_id);
    if (deployPending().has(key)) {
      return;
    }
    const current = switchState(
      fresh,
      optimistic()[key],
      false,
      drawer()?.paused ?? false,
    );
    if (current.disabled) {
      return;
    }

    const mode = effectiveMode(fresh, modeOverrides()[key], defaultDeployMode());
    optimistic.set(setOptimistic(optimistic(), key, next));
    setKeyActive(deployPending, key, true);
    try {
      const operationId = api.setSkillDeployment(agentKey, fresh.skill_id, next, mode);
      deploymentOperations.set({
        ...deploymentOperations(),
        [operationId]: { agentKey, rowKey: key, name: fresh.display_name, next },
      });
    } catch (error) {
      optimistic.set(clearOptimistic(optimistic(), key));
      setKeyActive(deployPending, key, false);
      reportDeploymentFailure(agentKey, toAppError(error));
    }
  }

  /** Picks one row's deployment mode; a deployed row stays as it was deployed. */
  function setDeploymentMode(candidate: DeploymentCandidate, mode: DeployMode): void {
    const agentKey = drawerKey();
    if (agentKey === null) {
      return;
    }
    const fresh = currentCandidate(agentKey, candidate.skill_id);
    if (fresh === null) {
      return;
    }
    const key = candidateKey(agentKey, fresh.skill_id);
    if (deployPending().has(key) || fresh.state === "deployed") {
      return;
    }
    if (effectiveMode(fresh, modeOverrides()[key], defaultDeployMode()) === mode) {
      return;
    }
    const current = switchState(
      fresh,
      optimistic()[key],
      false,
      drawer()?.paused ?? false,
    );
    if (current.disabled) {
      return;
    }
    modeOverrides.set(setModeOverride(modeOverrides(), key, mode));
  }

  effect(() => {
    for (const [operationId, request] of Object.entries(deploymentOperations())) {
      const snapshot = store.operation(operationId);
      if (
        snapshot !== null &&
        (snapshot.state === "succeeded" ||
          snapshot.state === "failed" ||
          snapshot.state === "cancelled")
      ) {
        settleDeployment(operationId, request, snapshot);
      }
    }
  });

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
      const target = agentByKey(store.agents(), key);
      if (target === null) {
        throw appError("NOT_FOUND", `unknown agent: ${key}`);
      }
      const result = await previewAgentSkill({ agent: target, entryPath: entry.path });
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

  // A deployment change anywhere refreshes the open drawer and the page snapshot.
  // What the effect starts reads and writes drawer state, so it runs untracked:
  // those writes must not schedule the effect that started them.
  let seenDeployments = false;
  effect(() => {
    store.deployments();
    if (!seenDeployments) {
      seenDeployments = true;
      return;
    }
    untracked(() => {
      const key = drawerKey();
      if (drawerOpen() && key !== null) {
        void loadDrawer(key);
      }
      const selected = store.selectedAgentKey();
      if (selected !== null) {
        void scan(selected);
      }
    });
  });

  // Any library revision invalidates every cached drawer and the directory
  // snapshots of the Agents that are not on screen: a deleted or renamed Skill
  // may no longer be where they showed it. Their in-flight scans are dropped
  // with them, and each directory is read again when its Agent is shown. The
  // shown Agent keeps its entries until the fresh scan arrives.
  effect(() => {
    store.skills();
    untracked(() => {
      drawers.set({});
      const selected = store.selectedAgentKey();
      const cached = scans();
      const kept: Record<string, AgentDirectorySnapshot> = {};
      if (selected !== null && cached[selected] !== undefined) {
        kept[selected] = cached[selected];
      }
      for (const key of Object.keys(cached)) {
        if (key === selected) {
          continue;
        }
        sequences.set(key, (sequences.get(key) ?? 0) + 1);
        setKeyActive(scanning, key, false);
      }
      scans.set(kept);
      const key = drawerKey();
      if (drawerOpen() && key !== null) {
        void loadDrawer(key);
      }
      if (selected !== null) {
        void scan(selected);
      }
    });
  });

  // The drawer belongs to the Agent it was opened for.
  effect(() => {
    const selected = store.selectedAgentKey();
    const key = drawerKey();
    if (drawerOpen() && key !== null && selected !== key) {
      drawerOpen.set(false);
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
    skillSummary,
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
    drawerOpen,
    drawer,
    drawerQuery,
    deployFiltered,
    deployRows,
    drawerBusy,
    openDrawer,
    closeDrawer,
    refreshDrawer,
    toggleDeployment,
    setDeploymentMode,
  };
}
