import { AgentsNative, PresetsNative } from "skills-manager-nsh-native";
import { computed, effect, linkedSignal, reduceMotion, resource, signal, type Signal, untracked } from "nsh";
import { FileDialog } from "nsh/desktop";
import { previewAgentSkill, scanAgentDirectory } from "../../lib/agents";
import { agentKeysForTargets, deployFailureText, loadDeploymentDrawer } from "../../lib/deploy";
import { toAppError } from "../../lib/errors";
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
  OperationTerminal,
  OperationTaskContext,
  PendingInspection,
  Preset,
  PresetDeploymentOutcome,
  PresetSkillFailure,
} from "../../lib/types";
import type { AppStore } from "../../store";
import {
  countSkills,
  filterEntries,
  workspaceGroups,
  workspaceTargetKey,
  type WorkspaceGroup,
} from "./model";
import {
  applyOutcome,
  candidateKey,
  effectiveMode,
  filterCandidates,
  rowsFor,
  switchState,
  type DeploymentChoice,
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

interface DeploymentRequest extends DeploymentChoice {
  targetKey: string;
  skillId: string;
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
  const cleanupPending = signal<ReadonlySet<string>>(new Set());
  const drawerQuery = signal("");
  const pendingDeployments = signal<Readonly<Record<string, DeploymentRequest>>>({});
  const presetPending = signal<ReadonlySet<string>>(new Set());
  const refreshVersion = signal(0);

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
  const targetSource = computed(() => {
    const target = currentTarget();
    return target === null ? null : { target, agent: agent()! };
  }, { equals: (left, right) => left?.target.key === right?.target.key &&
    left?.target.agentKey === right?.target.agentKey });
  const readSource = computed(() => {
    const selected = targetSource();
    return selected === null ? null : {
      selected,
      library: store.libraryRevision(), deployment: store.deploymentRevision(),
      refresh: refreshVersion(),
    };
  });
  const manualRefresh = signal<{ source: ReturnType<typeof readSource>; kind: "scan" | "drawer" } | null>(null);

  const directoryResource = resource(readSource, async (source) => ({
    source,
    snapshot: await scanAgentDirectory({
      agent: source.selected.agent, skills: untracked(store.skills),
      dataDir: appDataDirectory(), root: source.selected.target.root,
    }),
  }));
  const snapshot = computed<AgentDirectorySnapshot | null>(() => {
    const value = directoryResource();
    return value?.source.selected === targetSource() ? value.snapshot : null;
  });
  const scanError = computed(() => readSource() === null || directoryResource.loading() ||
    directoryResource.error() == null ? null : toAppError(directoryResource.error()));
  const entries = computed(() => snapshot()?.entries ?? []);
  const busy = () => directoryResource.loading() && manualRefresh()?.kind === "scan" &&
    manualRefresh()?.source === readSource();
  const showLoading = signal(false);
  effect(() => {
    targetSource();
    const loading = snapshot() === null && directoryResource.loading();
    untracked(() => showLoading.set(false));
    if (!loading) return;
    const timer = setTimeout(() => showLoading.set(true), 150);
    return () => clearTimeout(timer);
  });

  const cardFrame = signal<{ selected: ReturnType<typeof targetSource>; snapshot: AgentDirectorySnapshot | null } | null>(null);
  const cardsLeaving = computed(() => !reduceMotion() && cardFrame()?.snapshot != null &&
    cardFrame()?.selected !== targetSource());
  effect(() => {
    if (!cardsLeaving()) return;
    const timer = setTimeout(() => cardFrame.set({ selected: targetSource(), snapshot: snapshot() }), 80);
    return () => clearTimeout(timer);
  });
  effect(() => {
    const selected = targetSource();
    const current = snapshot();
    const reduced = reduceMotion();
    untracked(() => {
      if (reduced || cardFrame()?.snapshot == null || cardFrame()?.selected === selected) {
        cardFrame.set({ selected, snapshot: current });
      }
    });
  });
  const cardSnapshot = computed(() => reduceMotion() ? snapshot() : cardFrame()?.snapshot ?? null);
  const cardEntries = computed(() => cardSnapshot()?.entries ?? []);
  const cardFiltered = computed(() => filterEntries(cardEntries(), query()));
  const cardsVisible = computed(() => !cardsLeaving() && cardSnapshot() !== null);
  const summary = computed(() => {
    const current = snapshot();
    if (scanError() !== null || current?.error != null) return null;
    if (current !== null) return countSkills(current.entries);
    return targetSource() === null || showLoading() ? null : undefined;
  });

  const inspectionVersion = signal(0);
  const inspectionSource = computed(() => {
    const source = readSource();
    return source === null ? null : { ...source, inspection: inspectionVersion() };
  });
  const pendingResource = resource(inspectionSource, async (source) => {
    try {
      return { source, inspection: await AgentsNative.inspectPending(source.selected.target.root), error: null };
    } catch (error) {
      return { source, inspection: null, error: toAppError(error) };
    }
  });
  const pendingInspection = computed<PendingInspection>(() => {
    const value = pendingResource();
    return value?.source.selected === targetSource() && value.inspection !== null
      ? value.inspection : { paused: false, notes: [] };
  });
  const pendingError = computed(() => {
    const value = pendingResource();
    return value?.source.selected === targetSource() ? value.error : null;
  });
  const pendingValidation = computed(() => {
    const source = inspectionSource();
    if (source === null) return false;
    const previous = pendingResource()?.source;
    return previous?.selected !== source.selected || previous.refresh !== source.refresh ||
      previous.inspection !== source.inspection;
  });
  const writesBlocked = () => pendingValidation() || pendingInspection().paused || pendingError() !== null;
  const modeChoices = linkedSignal<Readonly<Record<string, DeployMode>>>(() => {
    targetKey();
    drawerOpen();
    return {};
  });
  const drawerKey = computed(() => drawerOpen() ? currentTarget()?.key ?? null : null);
  const drawerSource = computed(() => drawerOpen() ? readSource() : null);
  const drawerResource = resource(drawerSource, async (source): Promise<{
    source: typeof source; drawer: DeploymentDrawer;
  } | null> => ({
    source, drawer: await loadDeploymentDrawer({
      agent: source.selected.agent, dataDir: appDataDirectory(), root: source.selected.target.root,
    }),
  }));
  const drawer = computed<DeploymentDrawer | null>(() => {
    const value = drawerResource();
    return drawerOpen() && value?.source.selected === targetSource() ? value.drawer : null;
  });
  const drawerError = computed(() => {
    return !drawerOpen() || drawerResource.loading() || drawerResource.error() == null
      ? null : toAppError(drawerResource.error());
  });
  const drawerCandidates = computed(() => drawer()?.candidates ?? []);
  const deployFiltered = computed(() => filterCandidates(drawerCandidates(), drawerQuery()));
  const drawerBusy = () => drawerResource.loading() && manualRefresh()?.kind === "drawer" &&
    manualRefresh()?.source === readSource();

  const previewEntry = linkedSignal<AgentDirectoryEntry | null>(() => { targetKey(); return null; });
  const previewOpen = linkedSignal(() => { targetKey(); return false; });
  const previewRequest = signal<{ target: WorkspaceTarget; agent: NonNullable<ReturnType<typeof agent>>; entry: AgentDirectoryEntry } | null>(null);
  const previewSource = computed(() => previewOpen() ? previewRequest() : null);
  const previewResource = resource(previewSource, async (request) => {
    try {
      return { request, preview: await previewAgentSkill({
        agent: request.agent, entryPath: request.entry.path, root: request.target.root,
      }), error: null };
    } catch (error) {
      return { request, preview: null, error: toAppError(error) };
    }
  });
  const preview = computed<AgentSkillPreview | null>(() => {
    const value = previewResource();
    return value?.request === previewSource() ? value.preview : null;
  });
  const previewError = computed(() => {
    const value = previewResource();
    return value?.request === previewSource() ? value.error : null;
  });
  const previewLoading = () => previewResource.loading();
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
          presetIsEmpty(preset) || writesBlocked() || pendingNow ||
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
      modeChoices(),
      pendingDeployments(),
      store.updatingSkillIds(),
      pendingInspection().paused,
      defaultDeployMode(),
      pendingValidation() || pendingError() !== null,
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

  function cleanupBusy(entry: AgentDirectoryEntry): boolean {
    return cleanupPending().has(candidateKey(targetKey(), entry.name));
  }

  function cleanupDisabled(entry: AgentDirectoryEntry): boolean {
    return cardsLeaving() || writesBlocked() ||
      (entry.skill_id !== undefined && store.updatingSkillIds().has(entry.skill_id));
  }

  function clearDanglingLink(candidate: AgentDirectoryEntry): void {
    const entry = entries().find((item) => item.path === candidate.path);
    const target = currentTarget();
    if (
      entry === undefined || target === null || entry.kind !== "dangling_link" || cleanupDisabled(entry) ||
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
      run: (task) => AgentsNative.clearDanglingLink(
        target.agentKey, target.scope, target.root, entry.name, task.id, task.onEvent,
      ),
      onTerminal: (snapshot) => {
        setKeyActive(cleanupPending, key, false);
        if (snapshot.state === "failed") {
          store.notify("error", deployFailureText(text, store.errorText, snapshot.error));
        } else if (snapshot.state === "cancelled") {
          store.notify("info", text("common.cancelled"));
        } else {
          const warningPath = snapshot.result;
          store.notify(
            warningPath === null ? "success" : "warning",
            warningPath === null
              ? text("agents.cleanup.done")
              : text("agents.cleanup.backupFailed", { path: warningPath }),
          );
        }
      },
    });
  }

  function refresh(): void {
    void store.refreshAgents();
    refreshVersion.set(refreshVersion() + 1);
    manualRefresh.set({ source: readSource(), kind: "scan" });
  }

  function openDrawer(): void {
    if (readSource() === null) return;
    if (manualRefresh()?.kind === "drawer") manualRefresh.set(null);
    drawerResource.mutate(null);
    drawerQuery.set("");
    drawerOpen.set(true);
    inspectionVersion.set(inspectionVersion() + 1);
  }

  function closeDrawer(): void {
    drawerOpen.set(false);
  }

  function refreshDrawer(): void {
    refreshVersion.set(refreshVersion() + 1);
    manualRefresh.set({ source: readSource(), kind: "drawer" });
  }

  function reportDeploymentFailure(failure: AppError): void {
    const reason =
      failure.details !== null && typeof failure.details === "object"
        ? (failure.details as { reason?: unknown }).reason
        : undefined;
    if (reason === "link_failed") {
      store.notify("error", text("agents.deploy.linkFailed"));
    } else if (failure.code === "NOT_FOUND") {
      // 库记录已变化，同步列表以移除失效候选。
      void store.refreshSkills();
    } else {
      store.notify("error", deployFailureText(text, store.errorText, failure));
    }
  }

  /** Settles the captured request even if the user opened another target. */
  function settleDeployment(
    request: DeploymentRequest,
    snapshot: OperationTerminal<DeploymentOutcome>,
  ): void {
    const rowKey = candidateKey(request.targetKey, request.skillId);
    const pending = { ...pendingDeployments() };
    delete pending[rowKey];
    pendingDeployments.set(pending);

    if (snapshot.state === "cancelled") {
      store.notify("info", text("common.cancelled"));
      return;
    }
    if (snapshot.state === "failed") {
      reportDeploymentFailure(snapshot.error);
      return;
    }

    const outcome = snapshot.result;
    const current = drawerResource();
    if (drawerOpen() && current?.source.selected === targetSource() &&
      request.targetKey === current.source.selected.target.key) {
      drawerResource.mutate({ ...current, drawer: {
        ...current.drawer, candidates: applyOutcome(current.drawer.candidates, outcome),
      } });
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
  }

  /** Reads the row's current candidate from the drawer rather than a row closure. */
  function currentCandidate(skillId: string): DeploymentCandidate | null {
    if (!store.skills().some((skill) => skill.id === skillId)) return null;
    return drawerCandidates().find((candidate) => candidate.skill_id === skillId) ?? null;
  }

  /** Flips one switch and lets the shared operation indicator track the write. */
  function toggleDeployment(candidate: DeploymentCandidate, next: boolean): void {
    const key = drawerKey();
    const target = currentTarget();
    if (key === null || target === null || target.key !== key) {
      return;
    }
    const fresh = currentCandidate(candidate.skill_id);
    if (fresh === null || writesBlocked() || store.updatingSkillIds().has(fresh.skill_id)) return;
    const rowKey = candidateKey(key, fresh.skill_id);
    if (pendingDeployments()[rowKey] !== undefined) {
      return;
    }
    const state = switchState(
      fresh,
      undefined,
      false,
      pendingInspection().paused,
    );
    if (state.disabled || state.checked === next) {
      return;
    }

    const mode = effectiveMode(fresh, modeChoices()[rowKey], defaultDeployMode());
    const request: DeploymentRequest = {
      targetKey: target.key,
      skillId: fresh.skill_id,
      next,
      mode,
    };
    pendingDeployments.set({ ...pendingDeployments(), [rowKey]: request });
    store.startOperation({
      kind: next ? "deploy" : "undeploy",
      deploymentAgentKeys: target.deploymentAgentKeys,
      label: {
        name: fresh.display_name,
        source: targetName(),
      },
      locks: deploymentLocks(target.root, fresh.skill_id),
      run: (task: OperationTaskContext) =>
        AgentsNative.setSkillDeployment(
          target.agentKey,
          fresh.skill_id,
          next,
          mode,
          target.scope,
          task.id,
          task.onEvent,
        ),
      onTerminal: (snapshot) => settleDeployment(request, snapshot),
    });
  }

  /** Picks one row's deployment mode; a deployed row stays as it was deployed. */
  function setDeploymentMode(candidate: DeploymentCandidate, mode: DeployMode): void {
    const key = drawerKey();
    if (key === null) {
      return;
    }
    const fresh = currentCandidate(candidate.skill_id);
    if (fresh === null || writesBlocked() || store.updatingSkillIds().has(fresh.skill_id)) {
      return;
    }
    const rowKey = candidateKey(key, fresh.skill_id);
    if (pendingDeployments()[rowKey] !== undefined || fresh.state === "deployed") {
      return;
    }
    if (effectiveMode(fresh, modeChoices()[rowKey], defaultDeployMode()) === mode) {
      return;
    }
    const state = switchState(
      fresh,
      undefined,
      false,
      pendingInspection().paused,
    );
    if (state.disabled) {
      return;
    }
    modeChoices.set({ ...modeChoices(), [rowKey]: mode });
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
    snapshot: OperationTerminal<PresetDeploymentOutcome>,
  ): void {
    setKeyActive(presetPending, presetPendingKey(request.targetKey, request.presetId), false);
    void store.refreshPresets();

    if (snapshot.state === "cancelled") {
      store.notify("info", text("common.cancelled"));
      return;
    }
    if (snapshot.state === "failed") {
      store.notify(
        "error",
        deployFailureText(text, store.errorText, snapshot.error),
      );
      return;
    }
    const outcome = snapshot.result;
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
      writesBlocked()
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
        PresetsNative.setPresetDeployment(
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

  function openPreview(entry: AgentDirectoryEntry): void {
    const target = currentTarget();
    const current = agent();
    const fresh = entries().find((item) => item.path === entry.path);
    if (cardsLeaving() || target === null || current === null || fresh?.previewable !== true) return;
    previewEntry.set(fresh);
    previewRequest.set({ target, agent: current, entry: fresh });
    previewOpen.set(true);
  }

  function closePreview(): void {
    previewOpen.set(false);
  }

  function previewClosed(): void {
    if (!previewOpen()) {
      previewEntry.set(null);
      previewRequest.set(null);
    }
  }

  function retryPreview(): void {
    previewResource.refetch();
  }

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
    scanError,
    entries,
    summary,
    cardSnapshot,
    cardEntries,
    cardFiltered,
    cardsLeaving,
    cardsVisible,
    busy,
    showLoading,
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
    drawerError,
    openDrawer,
    closeDrawer,
    refreshDrawer,
    toggleDeployment,
    setDeploymentMode,
    presetButtons,
    togglePreset,
  };
}
