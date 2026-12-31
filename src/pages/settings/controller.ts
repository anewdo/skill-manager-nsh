import { HttpNative } from "skills-manager-nsh-native";
import { linkedSignal, signal } from "nsh";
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
  const testChecks = signal<ConnectivityCheck[]>([]);
  const testError = signal<AppError | null>(null);

  async function persist(patch: SettingsPatch): Promise<boolean> {
    saveError.set(null);
    try {
      await store.saveSettings(patch);
      return true;
    } catch (error) {
      saveError.set(store.errorText(toAppError(error)));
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
    if (normalized !== null && saved?.mode === "custom" && saved.customUrl === normalized) {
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
      const checks = await HttpNative.testConnectivity();
      for (const check of checks) {
        if (!check.ok && check.error !== null) {
          console.warn(
            `[connectivity] target=${check.target} error=${JSON.stringify(check.error)}`,
          );
        }
      }
      testChecks.set(checks);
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
    testChecks,
    testError,
    testConnectivity,
    dataDir,
    dataDirError,
    loadDataDirectory,
  };
}
