import { HttpNative } from "skills-manager-nsh-native";
import { computed, linkedSignal, signal } from "nsh";
import { toAppError } from "../../lib/errors";
import { appDataDirectory } from "../../lib/paths";
import { tryNormalizeProxyUrl } from "../../lib/settings";
import type {
  AppError,
  ConnectivityCheck,
  DeployMode,
  Language,
  ProxyMode,
  SettingsPatch,
  Theme,
} from "../../lib/types";
import type { AppStore } from "../../store";
import {
  normalizeMirrorUrl,
  updateCheckIntervalHours,
  updateCheckIntervalOption,
  type UpdateCheckIntervalOption,
} from "./model";

export type SettingsController = ReturnType<typeof createSettingsController>;

/** The settings page's state. Every change is saved at once and undone if saving fails. */
export function createSettingsController(store: AppStore) {
  const text = store.text;

  const language = linkedSignal<Language>(() => store.settings()?.language ?? "zh_cn");
  const theme = linkedSignal<Theme>(() => store.settings()?.theme ?? "system");
  const deployMode = linkedSignal<DeployMode>(() => store.settings()?.deployMode ?? "link");
  const proxyMode = linkedSignal<ProxyMode>(() => store.settings()?.proxy.mode ?? "system");
  const customUrl = linkedSignal(() => store.settings()?.proxy.customUrl ?? "");
  const mirrorEnabled = linkedSignal(() => store.settings()?.githubMirror.enabled ?? false);
  const mirrorUrl = linkedSignal(() => normalizeMirrorUrl(store.settings()?.githubMirror.url ?? ""));
  const autoCheckUpdates = linkedSignal(() => store.settings()?.autoCheckUpdates ?? true);
  const updateCheckInterval = linkedSignal<UpdateCheckIntervalOption>(() =>
    updateCheckIntervalOption(store.settings()?.updateCheckIntervalHours ?? 3),
  );
  const saveError = signal<string | null>(null);

  const dataDir = signal<string | null>(null);
  const dataDirError = signal<AppError | null>(null);

  const testBusy = signal(false);
  const testAll = signal(false);
  const checks = signal<ConnectivityCheck[]>([]);
  const checkError = signal<AppError | null>(null);
  const checkedNetwork = signal<string | null>(null);
  const savedNetwork = () => {
    const settings = store.settings();
    return JSON.stringify([settings?.proxy, settings?.githubMirror]);
  };
  const testChecks = computed(() => checkedNetwork() === savedNetwork() ? checks() : []);
  const testError = computed(() => checkedNetwork() === savedNetwork() ? checkError() : null);
  let testRequest = 0;
  let networkSaving: Promise<boolean> = Promise.resolve(true);
  let proxySaveRequest = 0;
  let mirrorEnabledSaveRequest = 0;
  let mirrorUrlSaveRequest = 0;
  let saveRequest = 0;

  async function persist(patch: SettingsPatch): Promise<boolean> {
    const request = ++saveRequest;
    saveError.set(null);
    try {
      await store.saveSettings(patch);
      return true;
    } catch (error) {
      if (request === saveRequest) saveError.set(store.errorText(toAppError(error)));
      return false;
    }
  }

  async function setLanguage(value: Language): Promise<void> {
    const previous = language();
    language.set(value);
    if (!(await persist({ language: value }))) {
      language.set(previous);
    }
  }

  async function setTheme(value: Theme): Promise<void> {
    const previous = theme();
    theme.set(value);
    if (!(await persist({ theme: value }))) {
      theme.set(previous);
    }
  }

  async function setDeployMode(value: DeployMode): Promise<void> {
    const previous = deployMode();
    deployMode.set(value);
    if (!(await persist({ deploy_mode: value }))) {
      deployMode.set(previous);
    }
  }

  function clearTest(): void {
    testRequest++;
    testBusy.set(false);
    checks.set([]);
    checkError.set(null);
    checkedNetwork.set(null);
  }

  function persistNetwork(patch: SettingsPatch): Promise<boolean> {
    const task = persist(patch);
    networkSaving = task;
    void task.then(() => {
      if (networkSaving === task) networkSaving = Promise.resolve(true);
    });
    return task;
  }

  function setProxyMode(value: ProxyMode): void {
    const request = ++proxySaveRequest;
    proxyMode.set(value);
    clearTest();
    saveError.set(null);
    if (value === "custom" && customUrl().trim() === "") return;
    const proxy = value === "custom"
      ? { mode: value, custom_url: customUrl().trim() }
      : { mode: value };
    void persistNetwork({ proxy }).then((saved) => {
      if (!saved && request === proxySaveRequest) {
        proxyMode.set(store.settings()?.proxy.mode ?? "system");
      }
    });
  }

  function editCustomUrl(value: string): void {
    proxySaveRequest++;
    customUrl.set(value);
    clearTest();
    saveError.set(null);
  }

  /** Saves the custom proxy address when it differs from the saved one. */
  async function saveCustomUrl(): Promise<boolean> {
    if (proxyMode() !== "custom") {
      return true;
    }
    const url = customUrl().trim();
    if (url === "") {
      saveError.set(text("settings.proxy.required"));
      return false;
    }
    const saved = store.settings()?.proxy;
    const normalized = tryNormalizeProxyUrl(url);
    if (normalized !== null && saved?.mode === "custom" && saved.customUrl === normalized) {
      return true;
    }
    proxySaveRequest++;
    return await persistNetwork({ proxy: { mode: "custom", custom_url: url } });
  }

  async function testConnectivity(allMirrors = false): Promise<void> {
    if (testBusy()) return;
    clearTest();
    const request = testRequest;
    testAll.set(allMirrors);
    testBusy.set(true);
    let network: string | null = null;
    try {
      if (!(await networkSaving)) return;
      if (request !== testRequest || !(await saveCustomUrl())) return;
      if (!(await networkSaving)) return;
      if (request !== testRequest) return;
      network = savedNetwork();
      checkedNetwork.set(network);
      const result = await HttpNative.testConnectivity(allMirrors);
      if (request !== testRequest || savedNetwork() !== network) return;
      checks.set(result);
    } catch (error) {
      if (request === testRequest && network === savedNetwork()) {
        checkError.set(toAppError(error));
      }
    } finally {
      if (request === testRequest) testBusy.set(false);
    }
  }

  async function setMirrorEnabled(value: boolean): Promise<void> {
    clearTest();
    const request = ++mirrorEnabledSaveRequest;
    mirrorEnabled.set(value);
    saveError.set(null);
    if (!(await persistNetwork({ github_mirror: { enabled: value } })) && request === mirrorEnabledSaveRequest) {
      mirrorEnabled.set(store.settings()?.githubMirror.enabled ?? false);
    }
  }

  async function setMirrorUrl(value: string): Promise<void> {
    clearTest();
    const request = ++mirrorUrlSaveRequest;
    mirrorUrl.set(value);
    saveError.set(null);
    if (!(await persistNetwork({ github_mirror: { url: value } })) && request === mirrorUrlSaveRequest) {
      mirrorUrl.set(normalizeMirrorUrl(store.settings()?.githubMirror.url ?? ""));
    }
  }

  async function setAutoCheckUpdates(value: boolean): Promise<void> {
    const previous = autoCheckUpdates();
    autoCheckUpdates.set(value);
    saveError.set(null);
    if (!(await persist({ auto_check_updates: value }))) {
      autoCheckUpdates.set(previous);
    }
  }

  async function setUpdateCheckInterval(value: UpdateCheckIntervalOption): Promise<void> {
    const previous = updateCheckInterval();
    updateCheckInterval.set(value);
    saveError.set(null);
    if (!(await persist({ update_check_interval_hours: updateCheckIntervalHours(value) }))) {
      updateCheckInterval.set(previous);
    }
  }

  async function loadDataDirectory(): Promise<void> {
    dataDirError.set(null);
    try {
      dataDir.set(appDataDirectory());
    } catch (error) {
      dataDirError.set(toAppError(error));
    }
  }

  void loadDataDirectory();

  return {
    language,
    theme,
    deployMode,
    proxyMode,
    customUrl,
    mirrorEnabled,
    mirrorUrl,
    saveError,
    dismissSaveError: () => saveError.set(null),
    setLanguage,
    setTheme,
    setDeployMode,
    setProxyMode,
    editCustomUrl,
    saveCustomUrl,
    setMirrorEnabled,
    setMirrorUrl,
    autoCheckUpdates,
    updateCheckInterval,
    setAutoCheckUpdates,
    setUpdateCheckInterval,
    testBusy,
    testAll,
    testChecks,
    testError,
    testConnectivity,
    dataDir,
    dataDirError,
    loadDataDirectory,
  };
}
