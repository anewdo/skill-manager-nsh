import { setColorScheme, signal, type Signal } from "nsh";
import type { ToastMessage, ToastTone } from "../components/ui";
import { computeAgentSummaries, loadAgentAdapters } from "../lib/agents";
import * as api from "../lib/api";
import { loadDeploymentSummary } from "../lib/deploy";
import { appError, conflictSkillId, describeError, toAppError } from "../lib/errors";
import { loadSkillDescriptions, loadSkills } from "../lib/library";
import { installFromSource } from "../lib/install";
import { homeDirectory } from "../lib/paths";
import { createOperationQueue, type StartOperationInput } from "../lib/queue";
import { normalizeSettingsPatch } from "../lib/settings";
import { translate, type MessageKey, type MessageParams } from "../i18n";
import { reconcileSelection } from "./agents";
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
  ReleaseFailure,
  Settings,
  SettingsPatch,
  SkillSource,
} from "../lib/types";
import { createDownloads, type Downloads } from "./downloads";
import { createToasts } from "./toasts";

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
  refreshSkills(): Promise<void>;
  refreshDescriptions(): Promise<void>;
  refreshAgents(): Promise<void>;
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
  const selectedAgentKey = signal<string | null>(null);
  const agentsCollapsed = signal(false);
  const agentVisibilityPending = signal<ReadonlySet<string>>(new Set());
  const installs = signal<InstallTracker[]>([]);
  const toasts = createToasts();
  let downloads: Downloads;
  const queue = createOperationQueue({
    cancelTask: (id) => api.cancelTask(id),
    registerTask: (id) => api.registerTask(id),
    unregisterTask: (id) => api.unregisterTask(id),
    onLibraryChanged: () => {
      void refreshSkills();
      void refreshDescriptions();
      void refreshDeployments();
    },
    onDeploymentChanged: () => {
      void refreshAgents().then(refreshDeployments);
    },
    onProgress: (snapshot) => downloads.sample(snapshot),
    onTerminal: (snapshot) => {
      downloads.forget(snapshot.id);
      settleInstall(snapshot);
    },
    onCancelFailed: (error) => notifyFailure("operation.cancelFailed", error),
  });
  downloads = createDownloads(() => queue.operations());

  let started = false;
  let skillsRequest = 0;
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

  async function refreshSkills(): Promise<void> {
    const request = ++skillsRequest;
    try {
      const list = await loadSkills();
      if (request !== skillsRequest) {
        return;
      }
      skills.set(list);
      skillsError.set(null);
    } catch (error) {
      if (request !== skillsRequest) {
        return;
      }
      skillsError.set(toAppError(error));
    }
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
    } catch {
      // The library still reads without descriptions; the next change retries.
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
    } catch {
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
  }

  async function updateAgent(key: string, patch: AgentPatch): Promise<void> {
    const result = await queue.runWithWriteLock(() => api.updateAgent(key, patch));
    await refreshAgents();
    await refreshDeployments();
    reportReleaseFailures(result.warnings);
  }

  async function deleteAgent(key: string): Promise<void> {
    const result = await queue.runWithWriteLock(() => api.deleteAgent(key));
    await refreshAgents();
    await refreshDeployments();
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
      const value = await api.getSettings();
      settings.set(value);
      settingsError.set(null);
      setColorScheme(value.theme);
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
    settingsReady = loadSettings();
    void refreshSkills();
    void refreshDescriptions();
    void refreshAgents();
    void refreshDeployments();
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
    refreshSkills,
    refreshDescriptions,
    refreshAgents,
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
    cancelOperation,
    notify: toasts.push,
    dismissToast: toasts.dismiss,
    setToastsExpanded: toasts.setExpanded,
    dismissNewestToast: toasts.dismissNewest,
  };
}
