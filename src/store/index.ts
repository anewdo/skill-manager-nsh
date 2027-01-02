import { AgentsNative, PresetsNative, StoreNative, TasksNative, type DataDirectory } from "skills-manager-nsh-native";
import { computed, setColorScheme, signal, type Signal } from "nsh";
import { computeAgentSummaries, loadAgentAdapters } from "../lib/agents";
import * as api from "../lib/api";
import { busyDeploymentAgents, loadDeploymentSummary } from "../lib/deploy";
import { appError, conflictSkillId, describeError, logError, toAppError } from "../lib/errors";
import { inspectSkillDirectories, loadSkillDescriptions, loadSkillDetail as readSkillDetail } from "../lib/library";
import { LIBRARY_WRITE_KEY, skillSourceLockKey } from "../lib/write-locks";
import { installFromSource } from "../lib/install";
import { retainMarketInstall } from "../lib/market";
import { findInstalledSource, installedSourceIndex, sourceIdentityKeys } from "../lib/source";
import { homeDirectory, openDataDirectory } from "../lib/paths";
import {
  createOperationQueue,
  pendingOperations as activeQueueOperations,
  updatingSkillIds as busyUpdatingSkills,
  type StartOperationInput,
} from "../lib/queue";
import { normalizeSettingsPatch, normalizeUpdateCheckInterval } from "../lib/settings";
import { checkUpdates } from "../lib/update";
import { translate, type MessageKey, type MessageParams } from "../i18n";
import { reconcileSelection } from "./agents";
import { reconcilePresetSelection } from "./presets";
import type {
  AgentDraft,
  AgentPatch,
  AgentRecord,
  AgentSummary,
  AppError,
  DeploymentAgent,
  InstalledSkill,
  InstallResult,
  InstallStatus,
  OperationLabel,
  OperationChange,
  OperationTerminal,
  Preset,
  ReleaseFailure,
  Settings,
  SettingsPatch,
  SkillSource,
  SkillPreview,
  SkillDetail,
} from "../lib/types";
import { createDownloads, type Downloads } from "./downloads";
import { createToasts, type ToastMessage, type ToastTone } from "./toasts";
import { createNotifications, type AppNotification, type NotificationInput } from "./notifications";
import { createUpdateCheckScheduler, type StartupUpdateProgress, type UpdateCheckScheduler } from "./update-check";

export type TextFn = (key: MessageKey, params?: MessageParams) => string;

export interface PresetSyncState {
  phase: "running" | "refreshing" | "failed";
  membership?: { skillId: string; included: boolean };
}

export interface AppStore {
  readonly dataDirectory: Signal<DataDirectory | null>;
  readonly settings: Signal<Settings | null>;
  readonly settingsError: Signal<AppError | null>;
  /** Every Installed Skill of the library. */
  readonly skills: Signal<InstalledSkill[]>;
  readonly skillsError: Signal<AppError | null>;
  /** The SKILL.md description of each Skill, by Skill id; unreadable ones are left out. */
  readonly descriptions: Signal<Readonly<Record<string, string>>>;
  readonly libraryRefreshing: Signal<boolean>;
  readonly libraryRevision: Signal<number>;
  readonly deploymentRevision: Signal<number>;
  /** Every built-in and custom Agent, in navigation order. */
  readonly agents: Signal<AgentSummary[]>;
  /** Stored custom Agent records, including their unconfigured project paths. */
  readonly agentRecords: Signal<AgentRecord[]>;
  readonly agentsError: Signal<AppError | null>;
  /** Which Agents each Skill is recorded as deployed to, by Skill id. */
  readonly deployments: Signal<Readonly<Record<string, DeploymentAgent[]>>>;
  /** Every Preset with its members and enabled Agents. */
  readonly presets: Signal<Preset[]>;
  readonly presetSync: Signal<Readonly<Record<string, PresetSyncState>>>;
  /** The Preset shown by the Presets page; null when there is none. */
  readonly selectedPresetId: Signal<string | null>;
  readonly presetsCollapsed: Signal<boolean>;
  /** The Agent shown by the Agents page; null when every Agent is hidden. */
  readonly selectedAgentKey: Signal<string | null>;
  readonly agentVisibilityPending: Signal<ReadonlySet<string>>;
  /** 排队或运行中的部署写任务涉及的全部 Agent。 */
  readonly agentDeploymentPending: () => ReadonlySet<string>;
  readonly updatingSkillIds: () => ReadonlySet<string>;
  readonly toastMessage: () => ToastMessage | null;
  readonly notifications: () => readonly AppNotification[];
  readonly retryingNotifications: () => ReadonlySet<string>;
  readonly startupUpdateProgress: () => StartupUpdateProgress | null;
  readonly downloads: Downloads;
  /** A message in the language of the settings; reactive. */
  readonly text: TextFn;
  /** An error as a sentence in the language of the settings. */
  errorText(error: AppError): string;
  start(): Promise<void>;
  refreshSettings(): Promise<void>;
  refreshSkills(): Promise<void>;
  refreshLibrary(): Promise<void>;
  loadSkillDetail(id: string, abort: AbortSignal): Promise<SkillDetail | null>;
  refreshAgents(): Promise<void>;
  refreshPresets(): Promise<void>;
  createPreset(name: string): Promise<Preset>;
  renamePreset(id: string, name: string): Promise<Preset>;
  deletePreset(id: string): Promise<void>;
  selectPreset(id: string): void;
  setPresetsCollapsed(collapsed: boolean): void;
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
  saveSettings(patch: SettingsPatch): Promise<Settings>;
  installStatus(source: SkillSource): InstallStatus;
  /** Queues an operation and returns its id. */
  startOperation<T>(input: StartOperationInput<T>): string;
  startPresetOperation<T>(
    presetId: string,
    input: StartOperationInput<T> & { kind: "preset_sync" },
    membership?: PresetSyncState["membership"],
  ): string | null;
  startInstall(source: SkillSource, label: OperationLabel, preview?: SkillPreview): void;
  cancelOperation(id: string): void;
  toast(tone: ToastTone, message: string, durationMs?: number): void;
  notify(input: NotificationInput): void;
  dismissNotification(id: string): void;
  clearNotifications(): void;
}

/** The app's shared state: settings, the skill library and operations. */
export function createAppStore(): AppStore {
  const dataDirectory = signal<DataDirectory | null>(null);
  const settings = signal<Settings | null>(null);
  const settingsError = signal<AppError | null>(null);
  const skills = signal<InstalledSkill[]>([]);
  const skillsError = signal<AppError | null>(null);
  const descriptions = signal<Readonly<Record<string, string>>>({});
  const libraryRefreshing = signal(false);
  const libraryRevision = signal(0);
  const deploymentRevision = signal(0);
  const agents = signal<AgentSummary[]>([]);
  const agentRecords = signal<AgentRecord[]>([]);
  const agentsError = signal<AppError | null>(null);
  const deployments = signal<Readonly<Record<string, DeploymentAgent[]>>>({});
  const presets = signal<Preset[]>([]);
  const presetSync = signal<Readonly<Record<string, PresetSyncState>>>({});
  const selectedPresetId = signal<string | null>(null);
  const presetsCollapsed = signal(false);
  const selectedAgentKey = signal<string | null>(null);
  const agentVisibilityPending = signal<ReadonlySet<string>>(new Set());
  const toasts = createToasts();
  const notifications = createNotifications();
  const startupUpdateProgress = signal<StartupUpdateProgress | null>(null);
  let startupUpdateNotificationId: string | null = null;
  let downloads: Downloads;
  let autoUpdates: UpdateCheckScheduler | null = null;
  const queue = createOperationQueue({
    cancelTask: (id) => TasksNative.cancel(id),
    registerTask: (id) => TasksNative.register(id),
    unregisterTask: (id) => TasksNative.unregister(id),
    onProgress: (snapshot) => downloads.sample(snapshot),
    onTerminal: (snapshot) => {
      if (snapshot.state === "failed") {
        const name = snapshot.label?.name;
        logError(
          snapshot.error,
          `operation kind=${snapshot.kind} id=${snapshot.id}${name === undefined ? "" : ` name=${JSON.stringify(name)}`}`,
        );
      }
      downloads.forget(snapshot.id);
    },
    onCancelFailed: (error) => notifyFailure(error),
    onNetworkBusyChange: (busy) => autoUpdates?.queueBusyChanged(busy),
  });
  downloads = createDownloads(queue.operations);
  const pendingOperations = computed(() => activeQueueOperations(downloads.queue()));
  const installedSources = computed(() => installedSourceIndex(skills()));
  const pendingInstalls = computed(() => {
    const states = new Map<string, "queued" | "installing">();
    for (const operation of pendingOperations()) {
      if (operation.installSource === undefined) continue;
      for (const key of sourceIdentityKeys(operation.installSource)) {
        states.set(key, operation.state === "running" ? "installing" : "queued");
      }
    }
    return states;
  });
  const updatingSkillIds = computed(() => busyUpdatingSkills(pendingOperations()));
  const agentDeploymentPending = computed(() => busyDeploymentAgents(
    pendingOperations(), deployments(), updatingSkillIds(),
  ));
  autoUpdates = createUpdateCheckScheduler({
    settings: () => settings(),
    skills: () => skills(),
    awaitSkills: () => skillsRefreshing,
    refreshSkills: () => refreshSkills(),
    runCheck: (ids, context) => checkUpdates(ids, context, { recordFailures: false }),
    runBackground: (run, onEvent) => queue.runBackground(run, onEvent),
    onStartupProgress: startupUpdateProgress.set,
    onStartupUpdates: (count) => {
      const input: NotificationInput = {
        tone: "info",
        title: text("settings.update.autoCheck"),
        message: text("notification.updatesAvailable", { count }),
      };
      if (startupUpdateNotificationId === null) {
        startupUpdateNotificationId = notifications.push(input);
      } else {
        // 用户清除后保留本轮 ID，后续批次只更新仍在列表中的通知。
        notifications.update(startupUpdateNotificationId, input);
      }
    },
  });

  let started = false;
  let skillsRequest = 0;
  let libraryRequest = 0;
  let libraryRefresh: Promise<void> = Promise.resolve();
  let directoryWrites: Promise<void> = Promise.resolve();
  const detailRequests = new Map<string, AbortSignal>();
  let deploymentsRequest = 0;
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

  function notifyFailure(error: unknown): void {
    notifications.push({ tone: "error", title: text("operation.failed"), message: errorText(toAppError(error)) });
  }

  /** 元数据刷新等待在途本地刷新，避免覆盖新发现的缺失状态。 */
  function refreshSkills(inspectLocal = false): Promise<void> {
    const request = ++skillsRequest;
    const localRequest = inspectLocal ? ++libraryRequest : libraryRequest;
    const preceding = Promise.all([directoryWrites, inspectLocal ? Promise.resolve() : libraryRefresh]);
    if (inspectLocal) libraryRefreshing.set(true);
    const task = (async () => {
      try {
        await preceding;
        const records = await StoreNative.skills();
        if (!inspectLocal) {
          if (request !== skillsRequest) return;
          skills.set(records);
          skillsError.set(null);
          autoUpdates?.skillsChanged();
          return;
        }
        const plan = await inspectSkillDirectories(records);
        if (localRequest !== libraryRequest) return;
        if (plan.updates.length > 0) {
          const writes = queue.runWithWriteLock(async () => {
            const now = Date.now();
            for (const update of plan.updates) {
              if (localRequest !== libraryRequest) return;
              await StoreNative.updateSkillLocalState(update.id, update.currentHash, update.state, now);
            }
          });
          directoryWrites = writes.then(() => undefined, () => undefined);
          await writes;
        }
        if (localRequest !== libraryRequest) return;
        skills.set(plan.skills);
        skillsError.set(null);
        libraryRevision.set(libraryRevision() + 1);
        autoUpdates?.skillsChanged();
        void loadSkillDescriptions(plan.skills).then((summaries) => {
          if (localRequest !== libraryRequest) return;
          const bySkill: Record<string, string> = {};
          for (const item of summaries) {
            if (item.description !== null) bySkill[item.skill_id] = item.description;
          }
          descriptions.set(bySkill);
        }).catch((error) => {
          if (localRequest === libraryRequest) skillsError.set(toAppError(error));
        });
      } catch (error) {
        if (inspectLocal ? localRequest === libraryRequest : request === skillsRequest) {
          skillsError.set(toAppError(error));
        }
      } finally {
        if (inspectLocal && localRequest === libraryRequest) libraryRefreshing.set(false);
      }
    })();
    if (inspectLocal) libraryRefresh = task;
    skillsRefreshing = Promise.all([skillsRefreshing, task]).then(() => undefined);
    return task;
  }

  function refreshLibrary(): Promise<void> {
    return refreshSkills(true);
  }

  async function loadSkillDetail(id: string, abort: AbortSignal): Promise<SkillDetail | null> {
    detailRequests.set(id, abort);
    try {
      const revision = libraryRequest;
      const skill = await StoreNative.skill(id);
      if (skill === null) throw appError("NOT_FOUND", "skill was not found");
      const detail = await readSkillDetail(skill);
      await skillsRefreshing;
      const write = queue.runWithWriteLock(async () => {
        const current = await StoreNative.skill(id);
        if (abort.aborted || detailRequests.get(id) !== abort || revision !== libraryRequest ||
          current === null || current.rootRelpath !== skill.rootRelpath ||
          current.baselineHash !== skill.baselineHash || current.protectionHash !== skill.protectionHash ||
          current.installedRevision !== skill.installedRevision || current.source?.sourceKey !== skill.source?.sourceKey) return null;
        const updated = current.currentHash === detail.local.current_hash && current.localState === detail.local.state
          ? current
          : await StoreNative.updateSkillLocalState(id, detail.local.current_hash, detail.local.state, Date.now());
        const listed = skills().find((item) => item.id === id);
        if (listed !== undefined && (listed.currentHash !== updated.currentHash || listed.localState !== updated.localState)) {
          skills.set(skills().map((item) => item.id === id ? updated : item));
        }
        return { ...detail, skill: updated };
      }, { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey(id)] });
      directoryWrites = write.then(() => undefined, () => undefined);
      return await write;
    } finally {
      if (detailRequests.get(id) === abort) detailRequests.delete(id);
    }
  }

  async function refreshPresets(): Promise<void> {
    const request = ++presetsRequest;
    presetSync.set(Object.fromEntries(Object.entries(presetSync()).map(([id, state]) => [
      id, state.phase === "failed" ? { ...state, phase: "refreshing" as const } : state,
    ])));
    try {
      const list = await PresetsNative.list();
      if (request !== presetsRequest) {
        return;
      }
      presets.set(list);
      selectedPresetId.set(reconcilePresetSelection(list, selectedPresetId()));
      presetSync.set(Object.fromEntries(
        Object.entries(presetSync()).filter(([, state]) => state.phase === "running"),
      ));
    } catch (error) {
      if (request !== presetsRequest) return;
      const failure = toAppError(error);
      logError(failure, "presets");
      const next = { ...presetSync() };
      for (const [id, state] of Object.entries(next)) {
        if (state.phase !== "running") next[id] = { ...state, phase: "failed" };
      }
      presetSync.set(next);
    }
  }

  function startPresetOperation<T>(
    presetId: string,
    input: StartOperationInput<T> & { kind: "preset_sync" },
    membership?: PresetSyncState["membership"],
  ): string | null {
    if (presetSync()[presetId] !== undefined) return null;
    presetSync.set({ ...presetSync(), [presetId]: { phase: "running", membership } });
    return startOperation({
      ...input,
      onTerminal: (snapshot) => {
        presetSync.set({ ...presetSync(), [presetId]: { ...presetSync()[presetId], phase: "refreshing" } });
        void refreshPresets();
        input.onTerminal?.(snapshot);
      },
    });
  }

  async function createPreset(name: string): Promise<Preset> {
    const created = await queue.runWithWriteLock(() => PresetsNative.create(name));
    await refreshPresets();
    selectedPresetId.set(created.id);
    return created;
  }

  async function renamePreset(id: string, name: string): Promise<Preset> {
    const updated = await queue.runWithWriteLock(() => PresetsNative.rename(id, name));
    await refreshPresets();
    return updated;
  }

  async function deletePreset(id: string): Promise<void> {
    await queue.runWithWriteLock(() => PresetsNative.delete(id));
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

  async function refreshDeployments(): Promise<void> {
    const request = ++deploymentsRequest;
    try {
      const list = await loadDeploymentSummary();
      if (request !== deploymentsRequest) return;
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
      const records = await StoreNative.agentRecords();
      const list = await computeAgentSummaries({
        adapters,
        records,
        settings: current,
        home: homeDirectory(),
      });
      if (request !== agentsRequest) {
        return;
      }
      agentRecords.set(records);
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
      const hidden = current.hiddenAgents.filter((item) => item !== key);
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
      notifyFailure(error);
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
      notifyFailure(error);
      await refreshAgents();
    }
  }

  async function createAgent(draft: AgentDraft): Promise<void> {
    await queue.runWithWriteLock(() => AgentsNative.create(draft));
    await refreshAgents();
    await refreshDeployments();
    await refreshPresets();
  }

  async function updateAgent(key: string, patch: AgentPatch): Promise<void> {
    const name = patch.displayName ?? agents().find((agent) => agent.key === key)?.display_name ?? key;
    const result = await queue.runWithWriteLock(() => {
      ensureAgentIdle(key);
      return api.updateAgent(key, patch);
    });
    await refreshAgents();
    await refreshDeployments();
    await refreshPresets();
    reportAgentChange(name, result.warnings, "agents.updated");
  }

  async function deleteAgent(key: string): Promise<void> {
    const name = agents().find((agent) => agent.key === key)?.display_name ?? key;
    const result = await queue.runWithWriteLock(() => {
      ensureAgentIdle(key);
      return AgentsNative.delete(key);
    });
    await refreshAgents();
    await refreshDeployments();
    await refreshPresets();
    reportAgentChange(name, result.warnings, "agents.deleted");
  }

  function ensureAgentIdle(key: string): void {
    if (agentDeploymentPending().has(key)) {
      throw appError("CONFLICT", "Agent has pending deployment tasks", {
        details: { reason: "deployment_pending" },
      });
    }
  }

  function reportAgentChange(name: string, failures: ReleaseFailure[], successKey: MessageKey): void {
    if (failures.length === 0) {
      toasts.push("success", text(successKey, { name }));
      return;
    }
    notifications.push({
      tone: "warning",
      title: text(successKey, { name }),
      message: text("agents.releaseFailures"),
      details: [...new Set(failures.map((failure) => failure.path))],
    });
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

  async function loadSettings(): Promise<void> {
    try {
      const loaded = await StoreNative.getSettings();
      const interval = normalizeUpdateCheckInterval(loaded.updateCheckIntervalHours);
      const value =
        interval === loaded.updateCheckIntervalHours
          ? loaded
          : { ...loaded, updateCheckIntervalHours: interval };
      settings.set(value);
      settingsError.set(null);
      setColorScheme(value.theme);
      autoUpdates?.settingsChanged();
      if (interval !== loaded.updateCheckIntervalHours) {
        notifications.push({ tone: "info", title: text("notification.attention"), message: text("settings.update.intervalInvalid") });
      }
    } catch (error) {
      settingsError.set(toAppError(error));
    }
  }

  async function start(): Promise<void> {
    if (started) {
      return;
    }
    const directory = await openDataDirectory();
    dataDirectory.set(directory);
    started = true;
    downloads.start();
    const settingsLoaded = loadSettings();
    if (directory.relinkPending || directory.pending !== null) {
      void settingsLoaded.then(() => notifications.push({
        tone: "warning", title: text("notification.attention"), message: text(
          directory.relinkPending ? "settings.data.relinkPending" : "settings.data.failed",
        ),
      }));
    }
    settingsReady = settingsLoaded;
    const skillsLoaded = refreshLibrary();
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
      const value = await StoreNative.saveSettings(normalized);
      settings.set(value);
      settingsError.set(null);
      setColorScheme(value.theme);
      if (
        current.autoCheckUpdates !== value.autoCheckUpdates ||
        current.updateCheckIntervalHours !== value.updateCheckIntervalHours
      ) {
        autoUpdates?.settingsChanged();
      }
      return value;
    });
    settingsQueue = request.catch(() => undefined);
    return await request;
  }

  function installStatus(source: SkillSource): InstallStatus {
    for (const key of sourceIdentityKeys(source)) {
      const pending = pendingInstalls().get(key);
      if (pending !== undefined) return pending;
    }
    return findInstalledSource(installedSources(), source) === null ? "available" : "installed";
  }

  function startOperation<T>(input: StartOperationInput<T>): string {
    const changes = new Set<OperationChange["type"]>();
    let finished = false;
    let targetInvalidated = false;
    function invalidateTarget(): void {
      if (targetInvalidated) return;
      targetInvalidated = true;
      if (!changes.has("library-changed")) deploymentRevision.set(deploymentRevision() + 1);
    }
    function refreshChange(type: OperationChange["type"]): void {
      if (type === "library-changed") {
        void refreshLibrary();
        if (input.kind === "delete") void refreshPresets();
      } else if (type === "library-metadata-changed") {
        if (!changes.has("library-changed")) void refreshSkills();
      } else {
        invalidateTarget();
        void refreshAgents();
        void refreshDeployments();
      }
    }
    return queue.start({
      ...input,
      onTerminal: (snapshot) => {
        finished = true;
        if (input.kind === "deploy" || input.kind === "undeploy" ||
          input.kind === "clear_dangling_link" || input.kind === "preset_sync") invalidateTarget();
        for (const type of changes) refreshChange(type);
        input.onTerminal?.(snapshot);
      },
    }, (event) => {
      if (changes.has(event.type) || (event.type === "library-metadata-changed" && changes.has("library-changed"))) {
        return;
      }
      changes.add(event.type);
      if (event.type === "deployment-changed") ++deploymentsRequest;
      else {
        ++skillsRequest;
        if (event.type === "library-changed") ++libraryRequest;
      }
      if (finished) refreshChange(event.type);
    });
  }

  /** Reports an install that reached a terminal state and stops tracking it. */
  function settleInstall(
    snapshot: OperationTerminal<InstallResult>, source: SkillSource, label: OperationLabel,
    notificationId?: string,
  ): void {
    if (notificationId !== undefined) notifications.setRetrying(notificationId, false);
    if (snapshot.state === "cancelled") {
      toasts.push("info", text("common.cancelled"));
      return;
    }
    if (snapshot.state === "failed") {
      const error = snapshot.error;
      const conflictId = conflictSkillId(error);
      const existing = skills().find((item) => item.id === conflictId);
      let id = notifications.list().some((entry) => entry.id === notificationId) ? notificationId : undefined;
      const input: NotificationInput = {
        sourceKeys: sourceIdentityKeys(source),
        tone: conflictId === null ? "error" : "warning",
        title: text("notification.installFailed", { name: label.name }),
        message: conflictId === null ? errorText(error) : text("install.conflict", { name: existing?.displayName ?? conflictId }),
        retry: conflictId === null ? () => {
          if (notifications.list().some((entry) => entry.id === id)) startInstall(source, label);
        } : undefined,
      };
      if (id === undefined) id = notifications.push(input);
      else notifications.update(id, input);
      return;
    }
    if (notificationId !== undefined) notifications.dismiss(notificationId);
    const result = snapshot.result;
    const name = result.displayName;
    skills.set([...skills().filter((skill) => skill.id !== result.id), result]);
    if (result.unmanaged_copy) {
      toasts.push(
        "info",
        text("install.unmanagedCopy", {
          copy: result.unmanaged_copy,
          installed: result.rootRelpath,
        }), 4000,
      );
    } else {
      toasts.push("success", text("install.succeeded", { name }));
    }
  }

  function startInstall(source: SkillSource, label: OperationLabel, preview?: SkillPreview): void {
    const keys = sourceIdentityKeys(source);
    const previous = notifications.list().find((entry) => entry.sourceKeys?.some((key) => keys.includes(key)));
    const status = installStatus(source);
    if (status === "installed" && previous !== undefined) notifications.dismiss(previous.id);
    if (status !== "available") return;
    if (previous !== undefined) notifications.setRetrying(previous.id, true);
    const retained = retainMarketInstall(source, preview);
    startOperation({
      kind: "install",
      installSource: source,
      label,
      run: (task) => installFromSource(retained.source, task, retained.lease),
      onTerminal: (snapshot) => {
        retained.lease?.release();
        settleInstall(snapshot, retained.source, label, previous?.id);
      },
    });
  }

  function cancelOperation(id: string): void {
    queue.cancel(id);
  }

  return {
    dataDirectory,
    settings,
    settingsError,
    skills,
    skillsError,
    descriptions,
    libraryRefreshing,
    libraryRevision,
    deploymentRevision,
    agents,
    agentRecords,
    agentsError,
    deployments,
    presets,
    presetSync,
    selectedPresetId,
    presetsCollapsed,
    selectedAgentKey,
    agentVisibilityPending,
    agentDeploymentPending,
    updatingSkillIds,
    toastMessage: toasts.message,
    notifications: notifications.list,
    retryingNotifications: notifications.retrying,
    startupUpdateProgress,
    downloads,
    text,
    errorText,
    start,
    refreshSettings: loadSettings,
    refreshSkills,
    refreshLibrary,
    loadSkillDetail,
    refreshAgents,
    refreshPresets,
    createPreset,
    renamePreset,
    deletePreset,
    selectPreset,
    setPresetsCollapsed,
    setAgentVisible,
    setAgentOrder,
    setAllAgentsVisible,
    createAgent,
    updateAgent,
    deleteAgent,
    selectAgent,
    saveSettings,
    installStatus,
    startOperation,
    startPresetOperation,
    startInstall,
    cancelOperation,
    toast: toasts.push,
    notify: (input) => { notifications.push(input); },
    dismissNotification: notifications.dismiss,
    clearNotifications: notifications.clear,
  };
}
