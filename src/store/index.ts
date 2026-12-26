import { setColorScheme, signal, type Signal } from "nsh";
import type { ToastMessage, ToastTone } from "../components/ui";
import { computeAgentSummaries, loadAgentAdapters } from "../lib/agents";
import * as api from "../lib/api";
import { loadDeploymentSummary } from "../lib/deploy";
import { appError, conflictSkillId, describeError, logError, toAppError } from "../lib/errors";
import { loadSkillDescriptions, loadSkills } from "../lib/library";
import { installFromSource } from "../lib/install";
import { homeDirectory } from "../lib/paths";
import { createOperationQueue, type StartOperationInput } from "../lib/queue";
import { normalizeSettingsPatch, normalizeUpdateCheckInterval } from "../lib/settings";
import { checkUpdates } from "../lib/update";
import { translate, type MessageKey, type MessageParams } from "../i18n";
import { reconcileSelection } from "./agents";
import { reconcilePresetSelection } from "./presets";
import type {
  AgentDraft,
  AgentPatch,
  AgentSummary,
  AppError,
  DeploymentAgent,
  InstalledSkill,
  InstallResult,
  OperationLabel,
  OperationSnapshot,
  Preset,
  ReleaseFailure,
  Settings,
  SettingsPatch,
  SkillSource,
} from "../lib/types";
import { createDownloads, type Downloads } from "./downloads";
import { createToasts } from "./toasts";
import { createUpdateCheckScheduler, type UpdateCheckScheduler } from "./update-check";

/** One marketplace install the app has started and still tracks. */
export interface InstallTracker {
  operationId: string;
  sourceKey: string;
  installedBefore: string[];
}

export type TextFn = (key: MessageKey, params?: MessageParams) => string;

export interface AppStore {
  readonly settings: Signal<Settings | null>;
  readonly settingsError: Signal<AppError | null>;
  /** Every Installed Skill of the library. */
  readonly skills: Signal<InstalledSkill[]>;
  readonly skillsError: Signal<AppError | null>;
  /** The SKILL.md description of each Skill, by Skill id; unreadable ones are left out. */
  readonly descriptions: Signal<Readonly<Record<string, string>>>;
  /** Every built-in and custom Agent, in navigation order. */
  readonly agents: Signal<AgentSummary[]>;
  readonly agentsError: Signal<AppError | null>;
  /** Which Agents each Skill is recorded as deployed to, by Skill id. */
  readonly deployments: Signal<Readonly<Record<string, DeploymentAgent[]>>>;
  /** Every Preset with its members and enabled Agents. */
  readonly presets: Signal<Preset[]>;
  /** The Preset shown by the Presets page; null when there is none. */
  readonly selectedPresetId: Signal<string | null>;
  readonly presetsCollapsed: Signal<boolean>;
  /** The Agent shown by the Agents page; null when every Agent is hidden. */
  readonly selectedAgentKey: Signal<string | null>;
  readonly agentsCollapsed: Signal<boolean>;
  readonly agentVisibilityPending: Signal<ReadonlySet<string>>;
  /** The operation shown as active: a running one first (transfer before maintenance, then the earliest started), otherwise the earliest queued one. */
  readonly activeOperation: Signal<OperationSnapshot | null>;
  readonly installs: Signal<InstallTracker[]>;
  readonly toasts: Signal<ToastMessage[]>;
  readonly downloads: Downloads;
  /** A message in the language of the settings; reactive. */
  readonly text: TextFn;
  /** An error as a sentence in the language of the settings. */
  errorText(error: AppError): string;
  start(): void;
  refreshSettings(): Promise<void>;
  refreshSkills(): Promise<void>;
  refreshDescriptions(): Promise<void>;
  refreshAgents(): Promise<void>;
  refreshPresets(): Promise<void>;
  createPreset(name: string): Promise<Preset>;
  renamePreset(id: string, name: string): Promise<Preset>;
  deletePreset(id: string): Promise<void>;
  selectPreset(id: string): void;
  setPresetsCollapsed(collapsed: boolean): void;
  /** Keeps the heights the user dragged the sidebar's Workspace and Presets sections to. */
  setSidebarSectionHeights(workspaceHeight: number, presetsHeight: number): Promise<void>;
  setAgentVisible(key: string, visible: boolean): Promise<void>;
  /** Saves the order the Agents were dragged into; the sidebar follows it. */
  setAgentOrder(keys: string[]): Promise<void>;
  /** Shows or hides every Agent that is not already in that state. */
  setAllAgentsVisible(visible: boolean): Promise<void>;
  /** Creates a custom Agent; a rejected write leaves the list as it was. */
  createAgent(draft: AgentDraft): Promise<void>;
  updateAgent(key: string, patch: AgentPatch): Promise<void>;
  deleteAgent(key: string): Promise<void>;
  selectAgent(key: string): void;
  setAgentsCollapsed(collapsed: boolean): void;
  saveSettings(patch: SettingsPatch): Promise<Settings>;
  /** The latest snapshot of an operation the app has seen. */
  operation(id: string): OperationSnapshot | null;
  /** Queues an operation and returns its id. */
  startOperation<T>(input: StartOperationInput<T>): string;
  startInstall(source: SkillSource, label: OperationLabel): void;
  /** 重新启动失败的任务并隐藏原来的失败行；不支持重试时不做任何事。 */
  retryOperation(id: string): void;
  cancelOperation(id: string): void;
  notify(tone: ToastTone, message: string): void;
  dismissToast(id: string): void;
  /** Hold the toasts' timeouts while the stack is expanded under the pointer. */
  setToastsExpanded(expanded: boolean): void;
  /** Escape or the back button: dismiss the newest toast. */
  dismissNewestToast(): void;
}

/** The app's shared state: settings, the skill library and operations. */
export function createAppStore(): AppStore {
  const settings = signal<Settings | null>(null);
  const settingsError = signal<AppError | null>(null);
  const skills = signal<InstalledSkill[]>([]);
  const skillsError = signal<AppError | null>(null);
  const descriptions = signal<Readonly<Record<string, string>>>({});
  const agents = signal<AgentSummary[]>([]);
  const agentsError = signal<AppError | null>(null);
  const deployments = signal<Readonly<Record<string, DeploymentAgent[]>>>({});
  const presets = signal<Preset[]>([]);
  const selectedPresetId = signal<string | null>(null);
  const presetsCollapsed = signal(false);
  const selectedAgentKey = signal<string | null>(null);
  const agentsCollapsed = signal(false);
  const agentVisibilityPending = signal<ReadonlySet<string>>(new Set());
  const installs = signal<InstallTracker[]>([]);
  const toasts = createToasts();
  const installRetries = new Map<string, () => void>();
  let downloads: Downloads;
  let autoUpdates: UpdateCheckScheduler | null = null;
  const queue = createOperationQueue({
    cancelTask: (id) => api.cancelTask(id),
    registerTask: (id) => api.registerTask(id),
    unregisterTask: (id) => api.unregisterTask(id),
    onLibraryChanged: () => {
      void refreshSkills();
      void refreshDescriptions();
      void refreshDeployments();
      void refreshPresets();
    },
    onDeploymentChanged: () => {
      void refreshAgents().then(refreshDeployments);
    },
    onProgress: (snapshot) => downloads.sample(snapshot),
    onTerminal: (snapshot) => {
      if (snapshot.state === "failed" && snapshot.error !== null) {
        const name = snapshot.label?.name;
        logError(
          snapshot.error,
          `operation kind=${snapshot.kind} id=${snapshot.id}${name === undefined ? "" : ` name=${JSON.stringify(name)}`}`,
        );
      }
      downloads.forget(snapshot.id);
      settleInstall(snapshot);
      if (snapshot.state !== "failed") {
        installRetries.delete(snapshot.id);
      }
    },
    onCancelFailed: (error) => notifyFailure("operation.cancelFailed", error),
    onActiveChange: (active) => autoUpdates?.queueBusyChanged(active !== null),
  });
  downloads = createDownloads(() => queue.operations());
  autoUpdates = createUpdateCheckScheduler({
    settings: () => settings(),
    skills: () => skills(),
    awaitSkills: () => skillsRefreshing,
    refreshSkills: () => refreshSkills(),
    runCheck: (ids, context) => checkUpdates(ids, context, { recordFailures: false }),
    runBackground: (run, onEvent) => queue.runBackground(run, onEvent),
  });

  let started = false;
  let skillsRequest = 0;
  let skillsRefreshing: Promise<void> = Promise.resolve();
  let presetsRequest = 0;
  let agentsRequest = 0;
  let settingsQueue: Promise<unknown> = Promise.resolve();
  let settingsReady: Promise<void> | null = null;
  let agentVisibilityQueue: Promise<unknown> = Promise.resolve();

  const text: TextFn = (key, params) =>
    translate(settings()?.language ?? "zh_cn")(key, params);

  function errorText(error: AppError): string {
    return describeError(error, translate(settings()?.language ?? "zh_cn"));
  }

  function notifyFailure(prefix: MessageKey, error: unknown): void {
    toasts.push("error", `${text(prefix)}: ${errorText(toAppError(error))}`);
  }

  function refreshSkills(): Promise<void> {
    const request = ++skillsRequest;
    const task = (async () => {
      try {
        const list = await loadSkills();
        if (request !== skillsRequest) {
          return;
        }
        skills.set(list);
        skillsError.set(null);
        autoUpdates?.skillsChanged();
      } catch (error) {
        if (request !== skillsRequest) {
          return;
        }
        skillsError.set(toAppError(error));
      }
    })();
    skillsRefreshing = Promise.all([skillsRefreshing, task]).then(() => undefined);
    return task;
  }

  /** Reads every Skill's SKILL.md description; a failure leaves the last ones in place. */
  async function refreshDescriptions(): Promise<void> {
    try {
      const list = await loadSkillDescriptions();
      const bySkill: Record<string, string> = {};
      for (const item of list) {
        if (item.description !== null) {
          bySkill[item.skill_id] = item.description;
        }
      }
      descriptions.set(bySkill);
    } catch (error) {
      logError(toAppError(error), "descriptions");
      // The library still reads without descriptions; the next change retries.
    }
  }

  async function refreshPresets(): Promise<void> {
    const request = ++presetsRequest;
    try {
      const list = await api.listPresets();
      if (request !== presetsRequest) {
        return;
      }
      presets.set(list);
      selectedPresetId.set(reconcilePresetSelection(list, selectedPresetId()));
    } catch (error) {
      logError(toAppError(error), "presets");
      // The sidebar still reads without presets; the next change retries.
    }
  }

  async function createPreset(name: string): Promise<Preset> {
    const created = await queue.runWithWriteLock(() => api.createPreset(name));
    await refreshPresets();
    selectedPresetId.set(created.id);
    return created;
  }

  async function renamePreset(id: string, name: string): Promise<Preset> {
    const updated = await queue.runWithWriteLock(() => api.renamePreset(id, name));
    await refreshPresets();
    return updated;
  }

  async function deletePreset(id: string): Promise<void> {
    await queue.runWithWriteLock(() => api.deletePreset(id));
    await refreshPresets();
  }

  function selectPreset(id: string): void {
    if (presets().some((preset) => preset.id === id)) {
      selectedPresetId.set(id);
    }
  }

  function setPresetsCollapsed(collapsed: boolean): void {
    presetsCollapsed.set(collapsed);
  }

  async function setSidebarSectionHeights(
    workspaceHeight: number,
    presetsHeight: number,
  ): Promise<void> {
    try {
      await saveSettings({
        sidebar_workspace_height: workspaceHeight,
        sidebar_presets_height: presetsHeight,
      });
    } catch (error) {
      notifyFailure("settings.saveFailed", error);
    }
  }

  async function refreshDeployments(): Promise<void> {
    try {
      const list = await loadDeploymentSummary();
      const bySkill: Record<string, DeploymentAgent[]> = {};
      for (const summary of list) {
        bySkill[summary.skill_id] = summary.agents;
      }
      deployments.set(bySkill);
    } catch (error) {
      logError(toAppError(error), "deployments");
      // The library still reads without deployment notes; the next change retries.
    }
  }

  async function refreshAgents(): Promise<void> {
    const request = ++agentsRequest;
    try {
      if (settings() === null && settingsReady !== null) {
        await settingsReady;
      }
      const current = settings();
      if (current === null) {
        throw settingsError() ?? appError("INTERNAL", "settings are unavailable");
      }
      const adapters = await loadAgentAdapters();
      const records = await api.agentRecords();
      const builtinKeys = new Set(adapters.map((adapter) => adapter.key));
      const keys = [
        ...adapters.map((adapter) => adapter.key),
        ...records.filter((record) => !builtinKeys.has(record.key)).map((record) => record.key),
      ];
      const pending = await api.inspectPending(keys);
      const list = await computeAgentSummaries({
        adapters,
        records,
        settings: current,
        home: homeDirectory(),
        pending,
      });
      if (request !== agentsRequest) {
        return;
      }
      agents.set(list);
      agentsError.set(null);
      reconcileAgentSelection(list);
    } catch (error) {
      if (request !== agentsRequest) {
        return;
      }
      agentsError.set(toAppError(error));
    }
  }

  function reconcileAgentSelection(list: AgentSummary[]): void {
    selectedAgentKey.set(reconcileSelection(list, selectedAgentKey()));
  }

  function applyAgents(list: AgentSummary[]): void {
    agents.set(list);
    agentsError.set(null);
    reconcileAgentSelection(list);
  }

  async function setAgentVisible(key: string, visible: boolean): Promise<void> {
    const pending = new Set(agentVisibilityPending());
    pending.add(key);
    agentVisibilityPending.set(pending);
    const request = agentVisibilityQueue.then(async () => {
      if (!agents().some((agent) => agent.key === key)) {
        throw appError("NOT_FOUND", `unknown agent: ${key}`);
      }
      const current = settings();
      if (current === null) {
        throw appError("INTERNAL", "settings are unavailable");
      }
      const hidden = current.hidden_agents.filter((item) => item !== key);
      if (!visible) {
        hidden.push(key);
        hidden.sort();
      }
      await saveSettings({ hidden_agents: hidden });
      await refreshAgents();
    });
    agentVisibilityQueue = request.catch(() => undefined);
    try {
      await request;
    } catch (error) {
      notifyFailure("agents.visibilityFailed", error);
    } finally {
      const next = new Set(agentVisibilityPending());
      next.delete(key);
      agentVisibilityPending.set(next);
    }
  }

  /** Applies the order at once, then persists it; a rejected write refreshes the list. */
  async function setAgentOrder(keys: string[]): Promise<void> {
    const rank = new Map(keys.map((key, index) => [key, index]));
    applyAgents(
      [...agents()].sort(
        (left, right) =>
          (rank.get(left.key) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(right.key) ?? Number.MAX_SAFE_INTEGER),
      ),
    );
    try {
      const known = new Set(agents().map((agent) => agent.key));
      const order: string[] = [];
      for (const key of keys) {
        if (!known.has(key)) {
          throw appError("NOT_FOUND", `unknown agent: ${key}`);
        }
        if (!order.includes(key)) {
          order.push(key);
        }
      }
      await saveSettings({ agent_order: order });
      await refreshAgents();
    } catch (error) {
      notifyFailure("agents.orderFailed", error);
      await refreshAgents();
    }
  }

  async function createAgent(draft: AgentDraft): Promise<void> {
    await queue.runWithWriteLock(() => api.createAgent(draft));
    await refreshAgents();
    await refreshPresets();
  }

  async function updateAgent(key: string, patch: AgentPatch): Promise<void> {
    const result = await queue.runWithWriteLock(() => api.updateAgent(key, patch));
    await refreshAgents();
    await refreshDeployments();
    await refreshPresets();
    reportReleaseFailures(result.warnings);
  }

  async function deleteAgent(key: string): Promise<void> {
    const result = await queue.runWithWriteLock(() => api.deleteAgent(key));
    await refreshAgents();
    await refreshDeployments();
    await refreshPresets();
    reportReleaseFailures(result.warnings);
  }

  /** A site an old Agent directory still holds; the user has to remove it. */
  function reportReleaseFailures(failures: ReleaseFailure[]): void {
    for (const failure of failures) {
      toasts.push("warning", text("agents.releaseFailed", { path: failure.path }));
    }
  }

  async function setAllAgentsVisible(visible: boolean): Promise<void> {
    const pending = agentVisibilityPending();
    await Promise.all(
      agents()
        .filter((agent) => agent.visible !== visible && !pending.has(agent.key))
        .map((agent) => setAgentVisible(agent.key, visible)),
    );
  }

  function selectAgent(key: string): void {
    const agent = agents().find((item) => item.key === key);
    if (agent?.visible) {
      selectedAgentKey.set(key);
    }
  }

  function setAgentsCollapsed(collapsed: boolean): void {
    agentsCollapsed.set(collapsed);
  }

  async function loadSettings(): Promise<void> {
    try {
      const loaded = await api.getSettings();
      const interval = normalizeUpdateCheckInterval(loaded.update_check_interval_hours);
      const value =
        interval === loaded.update_check_interval_hours
          ? loaded
          : { ...loaded, update_check_interval_hours: interval };
      settings.set(value);
      settingsError.set(null);
      setColorScheme(value.theme);
      autoUpdates?.settingsChanged();
      if (interval !== loaded.update_check_interval_hours) {
        toasts.push("warning", text("settings.update.intervalInvalid"));
      }
    } catch (error) {
      settingsError.set(toAppError(error));
    }
  }

  function start(): void {
    if (started) {
      return;
    }
    started = true;
    downloads.start();
    const settingsLoaded = loadSettings();
    settingsReady = settingsLoaded;
    const skillsLoaded = refreshSkills();
    void refreshDescriptions();
    void refreshAgents();
    void refreshDeployments();
    void refreshPresets();
    autoUpdates?.start(Promise.all([settingsLoaded, skillsLoaded]).then(() => undefined));
  }

  /**
   * Applies a partial settings patch and takes effect at once.
   *
   * Patches are serialized so rapid auto-save changes cannot overwrite each
   * other with an older snapshot.
   */
  async function saveSettings(patch: SettingsPatch): Promise<Settings> {
    const request = settingsQueue.then(async () => {
      const current = settings();
      if (current === null) {
        throw appError("INTERNAL", "settings are unavailable");
      }
      const normalized = normalizeSettingsPatch(current, patch);
      const value = await api.saveSettings(normalized);
      settings.set(value);
      settingsError.set(null);
      setColorScheme(value.theme);
      if (
        current.auto_check_updates !== value.auto_check_updates ||
        current.update_check_interval_hours !== value.update_check_interval_hours
      ) {
        autoUpdates?.settingsChanged();
      }
      return value;
    });
    settingsQueue = request.catch(() => undefined);
    return await request;
  }

  function operation(id: string): OperationSnapshot | null {
    return queue.operation(id);
  }

  function startOperation<T>(input: StartOperationInput<T>): string {
    return queue.start(input);
  }

  function retryOperation(id: string): void {
    const retry = installRetries.get(id);
    if (retry === undefined) {
      return;
    }
    installRetries.delete(id);
    downloads.dismiss(id);
    retry();
  }

  /** Reports an install that reached a terminal state and stops tracking it. */
  function settleInstall(snapshot: OperationSnapshot): void {
    const tracker = installs().find((item) => item.operationId === snapshot.id);
    if (tracker === undefined) {
      return;
    }
    installs.set(installs().filter((item) => item.operationId !== snapshot.id));
    if (snapshot.state === "cancelled") {
      toasts.push("info", text("install.cancelled"));
      return;
    }
    if (snapshot.state === "failed") {
      if (snapshot.error === null) {
        toasts.push("error", text("install.failed"));
        return;
      }
      const error = toAppError(snapshot.error);
      const conflictId = conflictSkillId(error);
      if (conflictId === null) {
        notifyFailure("install.failed", error);
        return;
      }
      const existing = skills().find((item) => item.id === conflictId);
      toasts.push(
        "warning",
        text("install.conflict", { name: existing?.display_name ?? conflictId }),
      );
      return;
    }
    if (snapshot.state !== "succeeded") {
      return;
    }
    const result = snapshot.result as InstallResult | null;
    const name = result?.display_name ?? "";
    const reused = result !== null && tracker.installedBefore.includes(result.id);
    if (result !== null) {
      skills.set([...skills().filter((skill) => skill.id !== result.id), result]);
    }
    void refreshSkills();
    void refreshDescriptions();
    toasts.push(
      "success",
      reused ? text("install.reused", { name }) : text("install.succeeded", { name }),
    );
    if (result?.unmanaged_copy) {
      toasts.push(
        "info",
        text("install.unmanagedCopy", {
          copy: result.unmanaged_copy,
          installed: result.root_relpath,
        }),
      );
    }
  }

  function startInstall(source: SkillSource, label: OperationLabel): void {
    const installedBefore = skills().map((skill) => skill.id);
    const operationId = queue.start({
      kind: "install",
      label,
      run: (task) => installFromSource(source, task),
    });
    installRetries.set(operationId, () => startInstall(source, label));
    installs.set([
      ...installs(),
      { operationId, sourceKey: source.source_key, installedBefore },
    ]);
  }

  function cancelOperation(id: string): void {
    queue.cancel(id);
  }

  return {
    settings,
    settingsError,
    skills,
    skillsError,
    descriptions,
    agents,
    agentsError,
    deployments,
    presets,
    selectedPresetId,
    presetsCollapsed,
    selectedAgentKey,
    agentsCollapsed,
    agentVisibilityPending,
    activeOperation: queue.activeOperation,
    installs,
    toasts: toasts.list,
    downloads,
    text,
    errorText,
    start,
    refreshSettings: loadSettings,
    refreshSkills,
    refreshDescriptions,
    refreshAgents,
    refreshPresets,
    createPreset,
    renamePreset,
    deletePreset,
    selectPreset,
    setPresetsCollapsed,
    setSidebarSectionHeights,
    setAgentVisible,
    setAgentOrder,
    setAllAgentsVisible,
    createAgent,
    updateAgent,
    deleteAgent,
    selectAgent,
    setAgentsCollapsed,
    saveSettings,
    operation,
    startOperation,
    startInstall,
    retryOperation,
    cancelOperation,
    notify: toasts.push,
    dismissToast: toasts.dismiss,
    setToastsExpanded: toasts.setExpanded,
    dismissNewestToast: toasts.dismissNewest,
  };
}
