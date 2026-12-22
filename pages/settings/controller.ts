import { effect, signal } from "nsh";
import * as api from "../../lib/api";
import { toAppError } from "../../lib/errors";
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

  const language = signal<Language>("zh_cn");
  const theme = signal<Theme>("system");
  const deployMode = signal<DeployMode>("link");
  const proxyMode = signal<ProxyMode>("system");
  const customUrl = signal("");
  const mirrorEnabled = signal(false);
  const mirrorUrl = signal("");
  const autoCheckUpdates = signal(true);
  const updateCheckInterval = signal<UpdateCheckIntervalOption>("3");
  const saveError = signal<string | null>(null);

  const dataDir = signal<string | null>(null);
  const dataDirError = signal<AppError | null>(null);

  const testBusy = signal(false);
  const testChecks = signal<ConnectivityCheck[]>([]);
  const testError = signal<AppError | null>(null);

  // The controls show the saved settings whenever those change.
  effect(() => {
    const current = store.settings();
    if (current === null) {
      return;
    }
    language.set(current.language);
    theme.set(current.theme);
    deployMode.set(current.deploy_mode);
    proxyMode.set(current.proxy.mode);
    customUrl.set(current.proxy.custom_url ?? "");
    mirrorEnabled.set(current.github_mirror.enabled);
    mirrorUrl.set(normalizeMirrorUrl(current.github_mirror.url));
    autoCheckUpdates.set(current.auto_check_updates);
    updateCheckInterval.set(updateCheckIntervalOption(current.update_check_interval_hours));
  });

  async function persist(patch: SettingsPatch): Promise<boolean> {
    saveError.set(null);
    try {
      await store.saveSettings(patch);
      return true;
    } catch (error) {
      saveError.set(`${text("settings.saveFailed")}: ${store.errorText(toAppError(error))}`);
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
    testChecks.set([]);
    testError.set(null);
  }

  function setProxyMode(value: ProxyMode): void {
    proxyMode.set(value);
    clearTest();
    saveError.set(null);
    if (value !== "custom") {
      void persist({ proxy: { mode: value } });
    } else if (customUrl().trim() !== "") {
      void persist({ proxy: { mode: value, custom_url: customUrl().trim() } });
    }
  }

  function editCustomUrl(value: string): void {
    customUrl.set(value);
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
    if (normalized !== null && saved?.mode === "custom" && saved.custom_url === normalized) {
      return true;
    }
    return await persist({ proxy: { mode: "custom", custom_url: url } });
  }

  async function testConnectivity(): Promise<void> {
    if (testBusy() || !(await saveCustomUrl())) {
      return;
    }
    testBusy.set(true);
    clearTest();
    try {
      testChecks.set(await api.testConnectivity());
    } catch (error) {
      testError.set(toAppError(error));
    } finally {
      testBusy.set(false);
    }
  }

  async function setMirrorEnabled(value: boolean): Promise<void> {
    const previous = mirrorEnabled();
    mirrorEnabled.set(value);
    saveError.set(null);
    if (!(await persist({ github_mirror: { enabled: value } }))) {
      mirrorEnabled.set(previous);
    }
  }

  async function setMirrorUrl(value: string): Promise<void> {
    const previous = mirrorUrl();
    mirrorUrl.set(value);
    saveError.set(null);
    if (!(await persist({ github_mirror: { url: value } }))) {
      mirrorUrl.set(previous);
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
      dataDir.set(await api.dataDirectory());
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
    testChecks,
    testError,
    testConnectivity,
    dataDir,
    dataDirError,
    loadDataDirectory,
  };
}
