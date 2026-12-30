import { cleanup, computed, effect, linkedSignal, resource, signal, type Signal, untracked } from "nsh";
import { FileDialog } from "nsh/desktop";
import * as api from "../../lib/api";
import { previewAgentSkill, scanAgentDirectory } from "../../lib/agents";
import { agentKeysForTargets, deployFailureText, loadDeploymentDrawer } from "../../lib/deploy";
import { appError, toAppError } from "../../lib/errors";
import { appDataDirectory, directChildName, displayPath, pathBaseName, pathKey } from "../../lib/paths";
import {
  isPresetEnabledForTarget,
  presetIsEmpty,
  type PresetTargetRef,
} from "../../lib/presets";
import { normalizeProjectHistory } from "../../lib/settings";
import {
  deploymentLocks,
  LIBRARY_WRITE_KEY,
  presetTargetLocks,
  targetRootLockKey,
} from "../../lib/write-locks";
import type {
  AgentDirectoryEntry,
  AgentDirectorySnapshot,
  AgentSkillPreview,
  DeploymentScope,
  AppError,
  DeployMode,
  DeployScope,
  DeploymentCandidate,
  DeploymentDrawer,
  DeploymentOutcome,
  OperationSnapshot,
  PendingInspection,
  Preset,
  PresetDeploymentOutcome,
  PresetSkillFailure,
} from "../../lib/types";
import type { AppStore } from "../../store";
import {
  agentByKey,
  countSkills,
  filterEntries,
  workspaceGroups,
  workspaceTargetKey,
  type WorkspaceGroup,
} from "./model";
import {
  applyOutcome,
  candidateKey,
  clearOptimistic,
  clearTargetOptimistic,
  effectiveMode,
  filterCandidates,
  rowsFor,
  setModeOverride,
  setOptimistic,
  switchState,
} from "./deployment";

export type AgentsController = ReturnType<typeof createAgentsController>;

/** 当前作用域的目录目标，agentKey 仅用于调用原生部署原语。 */
interface WorkspaceTarget {
  key: string;
  agentKey: string;
  root: string;
  scope: DeploymentScope;
  deploymentAgentKeys: readonly string[];
}

interface DeploymentRequest {
  targetKey: string;
  skillId: string;
  next: boolean;
}

interface PresetToggleRequest {
  targetKey: string;
  presetId: string;
  presetName: string;
  next: boolean;
}

export interface PresetButtonView {
  preset: Preset;
  enabled: boolean;
  disabled: boolean;
  pending: boolean;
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

function presetPendingKey(targetKey: string, presetId: string): string {
  return `${targetKey}::${presetId}`;
}

/** 工作区按目录聚合当前作用域的成员，扫描、抽屉和操作状态均跟随目录目标。 */
export function createAgentsController(store: AppStore) {
  const text = store.text;

  const scope = signal<DeployScope>("global");
  const projectRoot = signal<string | null>(
    store.settings()?.projectHistory[0] ?? null,
  );
  const query = signal("");
  const scans = signal<Readonly<Record<string, AgentDirectorySnapshot>>>({});
  const scanning = signal<ReadonlySet<string>>(new Set());
  const sequences = new Map<string, number>();
  const inflightScans = new Map<string, Promise<void>>();
  const cleanupPending = signal<ReadonlySet<string>>(new Set());

  const previewEntry = signal<AgentDirectoryEntry | null>(null);
  const previewOpen = signal(false);
  const preview = signal<AgentSkillPreview | null>(null);
  const previewLoading = signal(false);
  const previewError = signal<AppError | null>(null);
  let previewSequence = 0;
  function resolveDataDir(): string {
    return appDataDirectory();
  }

  const drawerKey = signal<string | null>(null);
  const drawers = signal<Readonly<Record<string, DeploymentDrawer>>>({});
  const drawerLoading = signal<ReadonlySet<string>>(new Set());
  const drawerQuery = signal("");
  /** A row's own value while its write is running under the write lock. */
  const optimistic = signal<Readonly<Record<string, boolean>>>({});
  /** A row's chosen deployment mode, before or while it is deployed. */
  const modeOverrides = signal<Readonly<Record<string, DeployMode>>>({});
  const deployPending = signal<ReadonlySet<string>>(new Set());
  const presetPending = signal<ReadonlySet<string>>(new Set());
  const drawerSequences = new Map<string, number>();

  const groups = computed(() => workspaceGroups(store.agents(), scope(), projectRoot()));
  const group = computed(() => {
    const list = groups();
    return list.find((item) => item.members.some((member) => member.key === store.selectedAgentKey()))
      ?? list[0] ?? null;
  });
  const agent = computed(() => group()?.members[0] ?? null);
  const targetName = computed(
    () => group()?.members.map((member) => member.display_name).join(" / ") ?? "",
  );
  function selectGroup(selected: WorkspaceGroup): void {
    store.selectAgent(selected.members[0].key);
  }
  const projectHistory = computed<string[]>(
    () => store.settings()?.projectHistory ?? [],
  );
  const projectOptions = computed(() => {
    const selected = projectRoot();
    const list = projectHistory().map((path) => ({
      path,
      name: pathBaseName(path),
    }));
    if (
      selected === null ||
      list.some((option) => pathKey(option.path) === pathKey(selected))
    ) {
      return list;
    }
    return [{ path: selected, name: pathBaseName(selected) }, ...list];
  });
  const targetRoot = computed(() => group()?.root ?? null);
  const targetKey = computed(() => group()?.key ?? "");
  const drawerOpen = linkedSignal<boolean>(() => {
    targetKey();
    return false;
  });
  const projectUnavailable = computed(
    () =>
      scope() === "project" &&
      projectRoot() !== null &&
      agent() !== null &&
      targetRoot() === null,
  );
  const pendingResource = resource(targetRoot, async (root) => ({
    rootKey: pathKey(root),
    inspection: await api.inspectPending(root),
  }));
  const pendingInspection = computed<PendingInspection>(() => {
    const value = pendingResource();
    const root = targetRoot();
    return root !== null && value?.rootKey === pathKey(root) && !pendingResource.error()
      ? value.inspection
      : { paused: true, notes: [] };
  });
  const pendingError = computed(() => {
    const error = pendingResource.error();
    return error == null ? null : toAppError(error);
  });
  const currentTarget = computed<WorkspaceTarget | null>(() => {
    const current = agent();
    const root = targetRoot();
    const currentScope = scope();
    const selectedProject = projectRoot();
    const deploymentScope: DeploymentScope | null =
      currentScope === "global"
        ? { scope: "global" }
        : selectedProject === null
          ? null
          : { scope: "project", projectRoot: selectedProject };
    if (current === null || root === null || deploymentScope === null) {
      return null;
    }
    return {
      key: workspaceTargetKey(currentScope, root),
      agentKey: current.key,
      root,
      scope: deploymentScope,
      deploymentAgentKeys: agentKeysForTargets(store.agents(), [{
        rootPath: root,
        projectRoot: deploymentScope.scope === "project" ? deploymentScope.projectRoot : null,
      }]),
    };
  });
  const snapshot = computed<AgentDirectorySnapshot | null>(() => {
    return scans()[targetKey()] ?? null;
  });
  const entries = computed(() => snapshot()?.entries ?? []);
  const filtered = computed(() => filterEntries(entries(), query()));
  const skillSummary = computed(() => countSkills(entries()));
  const busy = computed(() => scanning().has(targetKey()));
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
  const defaultDeployMode = () => store.settings()?.deployMode ?? "link";
  const presetTarget = computed<PresetTargetRef | null>(() => {
    const target = currentTarget();
    if (target === null) {
      return null;
    }
    return {
      scope: target.scope.scope,
      rootKey: pathKey(target.root),
    };
  });
  const enabledPresetsByTarget = computed<ReadonlyMap<string, readonly Preset[]>>(() => {
    const index = new Map<string, Preset[]>();
    for (const preset of store.presets()) {
      for (const enabled of preset.enabledTargets) {
        const key = workspaceTargetKey(enabled.scope, enabled.rootPath);
        const list = index.get(key);
        if (list === undefined) {
          index.set(key, [preset]);
        } else {
          list.push(preset);
        }
      }
    }
    return index;
  });
  const presetButtons = computed<PresetButtonView[]>(() => {
    const current = agent();
    const target = presetTarget();
    if (current === null || target === null) {
      return [];
    }
    const pending = presetPending();
    const enabledIds = new Set(
      (enabledPresetsByTarget().get(targetKey()) ?? []).map((preset) => preset.id),
    );
    return store.presets().map((preset) => {
      const pendingNow = pending.has(presetPendingKey(targetKey(), preset.id));
      return {
        preset,
        enabled: enabledIds.has(preset.id),
        disabled:
          presetIsEmpty(preset) || pendingInspection().paused || pendingNow ||
          preset.skillIds.some((id) => store.updatingSkillIds().has(id)),
        pending: pendingNow,
      };
    });
  });
  const deployRows = computed(() => {
    const key = drawerKey();
    if (key === null) {
      return [];
    }
    const coverageBySkill = new Map<string, string[]>();
    for (const preset of enabledPresetsByTarget().get(key) ?? []) {
      for (const skillId of preset.skillIds) {
        const names = coverageBySkill.get(skillId);
        if (names === undefined) {
          coverageBySkill.set(skillId, [preset.name]);
        } else {
          names.push(preset.name);
        }
      }
    }
    return rowsFor(
      deployFiltered(),
      key,
      optimistic(),
      modeOverrides(),
      new Set([...deployPending(), ...Array.from(store.updatingSkillIds(), (id) => candidateKey(key, id))]),
      pendingInspection().paused,
      defaultDeployMode(),
    ).map((row) => {
      const names = coverageBySkill.get(row.candidate.skill_id) ?? [];
      if (names.length === 0) {
        return { ...row, presetNote: null };
      }
      return {
        ...row,
        presetNote: text("agents.deploy.presetProvided", {
          names: names.join(" / "),
        }),
      };
    });
  });

  /** Reuses an in-flight scan of the same target so concurrent triggers share one read. */
  function scan(target: WorkspaceTarget): Promise<void> {
    const inflight = inflightScans.get(target.key);
    if (inflight !== undefined) {
      return inflight;
    }
    const key = target.key;
    const request = (sequences.get(key) ?? 0) + 1;
    sequences.set(key, request);
    setKeyActive(scanning, key, true);
    const base = (async () => {
      try {
        const current = agentByKey(store.agents(), target.agentKey);
        if (current === null) {
          throw appError("NOT_FOUND", `unknown agent: ${target.agentKey}`);
        }
        const result = await scanAgentDirectory({
          agent: current,
          skills: store.skills(),
          dataDir: resolveDataDir(),
          root: target.root,
        });
        if (sequences.get(key) === request) {
          for (const issue of result.issues) {
            console.warn(
              `[agents] scan issue path=${JSON.stringify(issue.path)} message=${JSON.stringify(issue.message)}`,
            );
          }
          scans.set({ ...scans(), [key]: result });
        }
      } catch (error) {
        if (
          sequences.get(key) === request &&
          agentByKey(store.agents(), target.agentKey) !== null
        ) {
          store.notify("error", store.errorText(toAppError(error)));
        }
      } finally {
        if (sequences.get(key) === request) {
          setKeyActive(scanning, key, false);
        }
      }
    })();
    const task = base.finally(() => {
      if (inflightScans.get(key) === task) {
        inflightScans.delete(key);
      }
    });
    inflightScans.set(key, task);
    return task;
  }

  function cleanupBusy(entry: AgentDirectoryEntry): boolean {
    return cleanupPending().has(candidateKey(targetKey(), entry.name));
  }

  function cleanupDisabled(entry: AgentDirectoryEntry): boolean {
    return pendingInspection().paused ||
      (entry.skill_id !== undefined && store.updatingSkillIds().has(entry.skill_id));
  }

  function clearDanglingLink(entry: AgentDirectoryEntry): void {
    const target = currentTarget();
    if (
      target === null || entry.kind !== "dangling_link" || cleanupDisabled(entry) ||
      directChildName(target.root, entry.path) !== entry.name || cleanupBusy(entry)
    ) {
      return;
    }
    const key = candidateKey(target.key, entry.name);
    setKeyActive(cleanupPending, key, true);
    store.startOperation({
      kind: "clear_dangling_link",
      deploymentAgentKeys: target.deploymentAgentKeys,
      label: { name: entry.display_name ?? entry.name, source: targetName() },
      locks: { exclusive: [LIBRARY_WRITE_KEY, targetRootLockKey(target.root)] },
      run: (task) => api.clearDanglingLink(
        target.agentKey, target.scope, target.root, entry.name, task.id, task.onEvent,
      ),
      onTerminal: (snapshot) => {
        setKeyActive(cleanupPending, key, false);
        // 丢弃清理前的在途扫描，防止复用旧结果让已移除的链接继续显示。
        sequences.set(target.key, (sequences.get(target.key) ?? 0) + 1);
        inflightScans.delete(target.key);
        void scan(target);
        pendingResource.refetch();
        if (drawerOpen() && drawerKey() === target.key) {
          void loadDrawer(target);
        }
        if (snapshot.state === "failed") {
          store.notify("error", snapshot.error === null
            ? text("operation.failed") : deployFailureText(text, store.errorText, snapshot.error));
        } else if (snapshot.state === "cancelled") {
          store.notify("info", text("common.cancelled"));
        } else {
          const warningPath = snapshot.result as string | null;
          store.notify(
            warningPath === null ? "success" : "warning",
            warningPath === null
              ? text("agents.cleanup.done")
              : text("agents.deploy.cleanupFailed", { path: warningPath }),
          );
        }
      },
    });
  }

  /** Re-reads detection and the shown target's directory. */
  function refresh(): void {
    void store.refreshAgents();
    pendingResource.refetch();
    const target = currentTarget();
    if (target !== null) {
      void scan(target);
    }
  }

  /** Reads the library and this target; never used as write authority. */
  async function loadDrawer(target: WorkspaceTarget): Promise<void> {
    const key = target.key;
    const request = (drawerSequences.get(key) ?? 0) + 1;
    drawerSequences.set(key, request);
    setKeyActive(drawerLoading, key, true);
    try {
      const current = agentByKey(store.agents(), target.agentKey);
      if (current === null) {
        throw appError("NOT_FOUND", `unknown agent: ${target.agentKey}`);
      }
      const result = await loadDeploymentDrawer({
        agent: current,
        dataDir: resolveDataDir(),
        root: target.root,
      });
      if (drawerSequences.get(key) !== request) {
        return;
      }
      drawers.set({ ...drawers(), [key]: result });
      optimistic.set(clearTargetOptimistic(optimistic(), key, deployPending()));
    } catch (error) {
      if (
        drawerSequences.get(key) === request &&
        agentByKey(store.agents(), target.agentKey) !== null
      ) {
        store.notify("error", store.errorText(toAppError(error)));
      }
    } finally {
      if (drawerSequences.get(key) === request) {
        setKeyActive(drawerLoading, key, false);
      }
    }
  }

  function openDrawer(): void {
    const target = currentTarget();
    if (target === null) {
      return;
    }
    drawerKey.set(target.key);
    drawerQuery.set("");
    drawerOpen.set(true);
    pendingResource.refetch();
    void loadDrawer(target);
  }

  function closeDrawer(): void {
    drawerOpen.set(false);
  }

  /** Re-reads the library and the target after the user tidied the folder. */
  function refreshDrawer(): void {
    pendingResource.refetch();
    const key = drawerKey();
    const target = currentTarget();
    if (key !== null && target !== null && target.key === key) {
      void loadDrawer(target);
    }
  }

  function applyDrawerOutcome(key: string, outcome: DeploymentOutcome): void {
    // A settled write is newer than any drawer read still in flight: bump the
    // sequence so those reads discard their stale snapshot instead of rolling
    // this row's switch back to its pre-write value.
    drawerSequences.set(key, (drawerSequences.get(key) ?? 0) + 1);
    setKeyActive(drawerLoading, key, false);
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
  function refreshFailedDeployment(target: WorkspaceTarget): void {
    pendingResource.refetch();
    void store.refreshAgents();
    void scan(target);
    void loadDrawer(target);
  }

  function reportDeploymentFailure(target: WorkspaceTarget, failure: AppError): void {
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
      store.notify("error", deployFailureText(text, store.errorText, failure));
    }
    refreshFailedDeployment(target);
  }

  /** Settles the captured request even if the user opened another target. */
  function settleDeployment(
    request: DeploymentRequest,
    target: WorkspaceTarget,
    snapshot: OperationSnapshot,
  ): void {
    const rowKey = candidateKey(request.targetKey, request.skillId);
    setKeyActive(deployPending, rowKey, false);
    optimistic.set(clearOptimistic(optimistic(), rowKey));

    if (snapshot.state === "cancelled") {
      store.notify("info", text("common.cancelled"));
      void loadDrawer(target);
      return;
    }
    if (snapshot.state === "failed") {
      if (snapshot.error === null) {
        store.notify("error", text("agents.deploy.writeFailed"));
        refreshFailedDeployment(target);
      } else {
        reportDeploymentFailure(target, snapshot.error);
      }
      return;
    }

    const outcome = snapshot.result as DeploymentOutcome | null;
    if (outcome === null) {
      store.notify("error", text("agents.deploy.writeFailed"));
      refreshFailedDeployment(target);
      return;
    }
    applyDrawerOutcome(request.targetKey, outcome);
    if (outcome.mode != null) {
      // Retracting keeps the mode it was deployed with as the row's choice.
      modeOverrides.set(setModeOverride(modeOverrides(), rowKey, outcome.mode));
    }
    if (outcome.warning !== undefined) {
      if (outcome.warning === "backup_cleanup_failed") {
        store.notify(
          "warning",
          text("agents.deploy.cleanupFailed", { path: outcome.warningPath ?? "" }),
        );
      } else {
        console.warn(`[deploy] unknown warning=${JSON.stringify(outcome.warning)}`);
      }
    }
    // A committed change broadcasts deployment-changed, which refreshes the
    // page, the drawer and the library summary. One that changed nothing has
    // no event, so its row is reconciled here.
    if (!outcome.changed) {
      void loadDrawer(target);
    }
  }

  /** Reads the row's current candidate from the drawer rather than a row closure. */
  function currentCandidate(targetKey: string, skillId: string): DeploymentCandidate | null {
    const current = drawers()[targetKey];
    if (current === undefined) {
      return null;
    }
    return current.candidates.find((candidate) => candidate.skill_id === skillId) ?? null;
  }

  /** Flips one switch and lets the shared operation indicator track the write. */
  function toggleDeployment(candidate: DeploymentCandidate, next: boolean): void {
    const key = drawerKey();
    const target = currentTarget();
    if (key === null || target === null || target.key !== key) {
      return;
    }
    const fresh = currentCandidate(key, candidate.skill_id) ?? candidate;
    if (store.updatingSkillIds().has(fresh.skill_id)) return;
    const rowKey = candidateKey(key, fresh.skill_id);
    if (deployPending().has(rowKey)) {
      return;
    }
    const state = switchState(
      fresh,
      optimistic()[rowKey],
      false,
      pendingInspection().paused,
    );
    if (state.disabled) {
      return;
    }

    const mode = effectiveMode(fresh, modeOverrides()[rowKey], defaultDeployMode());
    optimistic.set(setOptimistic(optimistic(), rowKey, next));
    setKeyActive(deployPending, rowKey, true);
    const request: DeploymentRequest = {
      targetKey: target.key,
      skillId: fresh.skill_id,
      next,
    };
    store.startOperation({
      kind: next ? "deploy" : "undeploy",
      deploymentAgentKeys: target.deploymentAgentKeys,
      label: {
        name: fresh.display_name,
        source: targetName(),
      },
      locks: deploymentLocks(target.root, fresh.skill_id),
      run: (task) =>
        api.setSkillDeployment(
          target.agentKey,
          fresh.skill_id,
          next,
          mode,
          target.scope,
          task.id,
          task.onEvent,
        ),
      onTerminal: (snapshot) => settleDeployment(request, target, snapshot),
    });
  }

  /** Picks one row's deployment mode; a deployed row stays as it was deployed. */
  function setDeploymentMode(candidate: DeploymentCandidate, mode: DeployMode): void {
    const key = drawerKey();
    if (key === null) {
      return;
    }
    const fresh = currentCandidate(key, candidate.skill_id);
    if (fresh === null || store.updatingSkillIds().has(fresh.skill_id)) {
      return;
    }
    const rowKey = candidateKey(key, fresh.skill_id);
    if (deployPending().has(rowKey) || fresh.state === "deployed") {
      return;
    }
    if (effectiveMode(fresh, modeOverrides()[rowKey], defaultDeployMode()) === mode) {
      return;
    }
    const state = switchState(
      fresh,
      optimistic()[rowKey],
      false,
      pendingInspection().paused,
    );
    if (state.disabled) {
      return;
    }
    modeOverrides.set(setModeOverride(modeOverrides(), rowKey, mode));
  }

  /** Persists the chosen project history through the store's serialized settings queue. */
  function persistProjectHistory(next: string[]): void {
    store.saveSettings({ project_history: next }).catch((error: unknown) => {
      store.notify("error", store.errorText(toAppError(error)));
    });
  }

  /** Makes a project root the chosen one and remembers it first. */
  function useProject(root: string): void {
    const history = normalizeProjectHistory([root, ...projectHistory()]);
    projectRoot.set(root);
    persistProjectHistory(history);
  }

  /** Opens the platform folder picker to choose a project root. */
  async function chooseProject(): Promise<void> {
    try {
      const picked = await FileDialog.openFolder();
      if (picked === null) {
        return;
      }
      useProject(displayPath(picked));
    } catch (error) {
      store.notify("error", store.errorText(toAppError(error)));
    }
  }

  /** Removes one folder from the history; deleting the chosen one clears the selection. */
  function removeProject(root: string): void {
    const key = pathKey(root);
    const selected = projectRoot();
    if (selected !== null && pathKey(selected) === key) {
      projectRoot.set(null);
    }
    persistProjectHistory(
      normalizeProjectHistory(projectHistory().filter((item) => pathKey(item) !== key)),
    );
  }

  function presetFailureText(failure: PresetSkillFailure): string {
    return text("agents.presets.failure", {
      skill: failure.skillName,
      reason: deployFailureText(text, store.errorText, failure.error),
    });
  }

  function settlePresetToggle(
    request: PresetToggleRequest,
    snapshot: OperationSnapshot,
  ): void {
    setKeyActive(presetPending, presetPendingKey(request.targetKey, request.presetId), false);
    pendingResource.refetch();
    void store.refreshPresets();

    if (snapshot.state === "cancelled") {
      store.notify("info", text("common.cancelled"));
      return;
    }
    if (snapshot.state === "failed") {
      store.notify(
        "error",
        snapshot.error === null
          ? text("operation.failed")
          : deployFailureText(text, store.errorText, snapshot.error),
      );
      return;
    }
    const outcome = snapshot.result as PresetDeploymentOutcome | null;
    if (outcome === null) {
      store.notify("error", text("operation.failed"));
      return;
    }
    const summary = text(
      request.next ? "presets.notice.enabled" : "presets.notice.disabled",
      {
        name: request.presetName,
        changed: outcome.changed,
      },
    );
    if (outcome.failures.length === 0) {
      store.notify("success", summary);
    } else {
      const shown = outcome.failures.slice(0, 3).map(presetFailureText).join(" · ");
      store.notify(
        "warning",
        `${summary} · ${shown}${outcome.failures.length > 3 ? " …" : ""}`,
      );
    }
  }

  /** Switches one Preset on or off for the shown Agent in the shown scope. */
  function togglePreset(value: Preset): void {
    const preset = store.presets().find((item) => item.id === value.id);
    if (preset === undefined || preset.skillIds.some((id) => store.updatingSkillIds().has(id))) return;
    const current = agent();
    const target = currentTarget();
    const ref = presetTarget();
    if (current === null || target === null || ref === null) {
      return;
    }
    const pendingKey = presetPendingKey(target.key, preset.id);
    if (
      presetPending().has(pendingKey) ||
      presetIsEmpty(preset) ||
      pendingInspection().paused
    ) {
      return;
    }
    const next = !isPresetEnabledForTarget(preset, ref);
    setKeyActive(presetPending, pendingKey, true);
    const request: PresetToggleRequest = {
      targetKey: target.key,
      presetId: preset.id,
      presetName: preset.name,
      next,
    };
    store.startOperation({
      kind: "preset_sync",
      deploymentAgentKeys: target.deploymentAgentKeys,
      label: { name: preset.name, source: "preset" },
      locks: presetTargetLocks(target.root, preset.id, preset.skillIds),
      run: (task) =>
        api.setPresetDeployment(
          target.agentKey,
          preset.id,
          next,
          target.scope,
          task.id,
          task.onEvent,
        ),
      onTerminal: (snapshot) => settlePresetToggle(request, snapshot),
    });
  }

  /** Reads one entry's SKILL.md only after the user opens its preview. */
  async function openPreview(entry: AgentDirectoryEntry): Promise<void> {
    const target = currentTarget();
    if (target === null || !entry.previewable) {
      return;
    }
    const request = ++previewSequence;
    previewEntry.set(entry);
    previewOpen.set(true);
    preview.set(null);
    previewError.set(null);
    previewLoading.set(true);
    try {
      const current = agentByKey(store.agents(), target.agentKey);
      if (current === null) {
        throw appError("NOT_FOUND", `unknown agent: ${target.agentKey}`);
      }
      const result = await previewAgentSkill({
        agent: current,
        entryPath: entry.path,
        root: target.root,
      });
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

  // The chosen target is scanned the first time it is shown and again after
  // every switch, so changes made outside the app show up. Its earlier
  // snapshot stays on screen until the new scan arrives.
  let shownTargetKey: string | null = null;
  effect(() => {
    const target = currentTarget();
    if (target === null) {
      shownTargetKey = null;
      untracked(() => {
        closePreview();
        drawerKey.set(null);
      });
      return;
    }
    if (shownTargetKey === target.key) {
      return;
    }
    shownTargetKey = target.key;
    untracked(() => {
      closePreview();
      void scan(target);
    });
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
      pendingResource.refetch();
      const target = currentTarget();
      if (target === null) {
        return;
      }
      if (drawerOpen() && drawerKey() === target.key) {
        void loadDrawer(target);
      }
      void scan(target);
    });
  });

  // Any library revision invalidates every cached drawer and the directory
  // snapshots of the targets that are not on screen: a deleted or renamed Skill
  // may no longer be where they showed it. Their in-flight scans are dropped
  // with them, and each directory is read again when its target is shown. The
  // shown target keeps its entries until the fresh scan arrives.
  let seenSkills = false;
  effect(() => {
    store.skills();
    if (!seenSkills) {
      seenSkills = true;
      return;
    }
    untracked(() => {
      drawers.set({});
      const target = currentTarget();
      const key = target?.key ?? "";
      const cached = scans();
      const kept: Record<string, AgentDirectorySnapshot> = {};
      if (cached[key] !== undefined) {
        kept[key] = cached[key];
      }
      for (const other of Object.keys(cached)) {
        if (other === key) {
          continue;
        }
        sequences.set(other, (sequences.get(other) ?? 0) + 1);
        inflightScans.delete(other);
        setKeyActive(scanning, other, false);
      }
      scans.set(kept);
      if (target === null) {
        return;
      }
      if (drawerOpen() && drawerKey() === target.key) {
        void loadDrawer(target);
      }
      void scan(target);
    });
  });

  cleanup(() => {
    previewSequence += 1;
  });

  return {
    scope,
    projectRoot,
    projectOptions,
    useProject,
    chooseProject,
    removeProject,
    targetRoot,
    projectUnavailable,
    query,
    agent,
    groups,
    group,
    selectGroup,
    targetName,
    pendingInspection,
    pendingError,
    snapshot,
    entries,
    filtered,
    skillSummary,
    busy,
    cleanupBusy,
    cleanupDisabled,
    clearDanglingLink,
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
    presetButtons,
    togglePreset,
  };
}
