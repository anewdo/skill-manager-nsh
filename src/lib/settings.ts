import { appError } from "./errors";
import type {
  GithubMirrorSettings,
  ProxySettings,
  Settings,
  SettingsPatch,
} from "./types";

/** The GitHub acceleration mirrors the settings offer. */
export const GITHUB_MIRROR_URLS: readonly string[] = [
  "https://gh-proxy.com",
  "https://ghfast.top",
  "https://ghproxy.net",
  "https://ghproxy.cc",
  "https://hub.gitmirror.com",
];

export const DEFAULT_GITHUB_MIRROR_URL = GITHUB_MIRROR_URLS[0];

/** The automatic update check intervals the settings offer, in hours. */
export const UPDATE_CHECK_INTERVAL_OPTIONS = [3, 6, 12, 24, 72] as const;

export type UpdateCheckIntervalHours = (typeof UPDATE_CHECK_INTERVAL_OPTIONS)[number];

export const DEFAULT_UPDATE_CHECK_INTERVAL_HOURS: UpdateCheckIntervalHours = 3;

/** The smallest height the sidebar's Workspace section takes, in points. */
export const SIDEBAR_WORKSPACE_MIN_HEIGHT = 64;

/** The Workspace section's starting height, in points: five Agent rows. */
export const DEFAULT_SIDEBAR_WORKSPACE_HEIGHT = 168;

/** The smallest height the sidebar's Presets section takes, in points. */
export const SIDEBAR_PRESETS_MIN_HEIGHT = 96;

/** The Presets section's starting height, in points: its header, three Preset rows and the create button. */
export const DEFAULT_SIDEBAR_PRESETS_HEIGHT = 184;

/** Rounds the Workspace height and keeps it at or above its minimum. */
export function normalizeSidebarWorkspaceHeight(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SIDEBAR_WORKSPACE_HEIGHT;
  }
  return Math.max(SIDEBAR_WORKSPACE_MIN_HEIGHT, Math.round(value));
}

/** Rounds the Presets height and keeps it at or above its minimum. */
export function normalizeSidebarPresetsHeight(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SIDEBAR_PRESETS_HEIGHT;
  }
  return Math.max(SIDEBAR_PRESETS_MIN_HEIGHT, Math.round(value));
}

export function isUpdateCheckIntervalHours(value: number): value is UpdateCheckIntervalHours {
  return (UPDATE_CHECK_INTERVAL_OPTIONS as readonly number[]).includes(value);
}

/** The interval when it is one the settings offer, otherwise the default. */
export function normalizeUpdateCheckInterval(value: number): UpdateCheckIntervalHours {
  return isUpdateCheckIntervalHours(value) ? value : DEFAULT_UPDATE_CHECK_INTERVAL_HOURS;
}

/** Keeps the chosen option, falling back to the first one for unknown saved URLs. */
export function normalizeMirrorUrl(url: string): string {
  return GITHUB_MIRROR_URLS.includes(url) ? url : DEFAULT_GITHUB_MIRROR_URL;
}

/** Validates and stores a custom proxy URL with an explicit scheme. */
export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw appError("INVALID_INPUT", "custom proxy URL is required");
  }
  const withScheme = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw appError("INVALID_INPUT", "custom proxy URL is invalid");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname.length === 0
  ) {
    throw appError("INVALID_INPUT", "custom proxy must be an HTTP(S) URL with a host");
  }
  return withScheme;
}

/** Returns the normalized custom proxy URL, or null when it is not valid. */
export function tryNormalizeProxyUrl(raw: string): string | null {
  try {
    return normalizeProxyUrl(raw);
  } catch {
    return null;
  }
}

/** Merges a patch into the current settings and normalizes the merged result. */
export function normalizeSettingsPatch(current: Settings, patch: SettingsPatch): Settings {
  const merged: Settings = {
    language: patch.language ?? current.language,
    theme: patch.theme ?? current.theme,
    proxy: {
      mode: patch.proxy?.mode ?? current.proxy.mode,
      custom_url:
        patch.proxy?.custom_url !== undefined
          ? patch.proxy.custom_url
          : current.proxy.custom_url,
    },
    github_mirror: {
      enabled: patch.github_mirror?.enabled ?? current.github_mirror.enabled,
      url:
        patch.github_mirror?.url !== undefined
          ? patch.github_mirror.url
          : current.github_mirror.url,
    },
    show_market_avatars: patch.show_market_avatars ?? current.show_market_avatars,
    hidden_agents:
      patch.hidden_agents !== undefined
        ? [...patch.hidden_agents]
        : [...current.hidden_agents],
    agent_order:
      patch.agent_order !== undefined ? [...patch.agent_order] : [...current.agent_order],
    deploy_mode: patch.deploy_mode ?? current.deploy_mode,
    auto_check_updates: patch.auto_check_updates ?? current.auto_check_updates,
    update_check_interval_hours: normalizeUpdateCheckInterval(
      patch.update_check_interval_hours ?? current.update_check_interval_hours,
    ),
    sidebar_workspace_height: normalizeSidebarWorkspaceHeight(
      patch.sidebar_workspace_height ?? current.sidebar_workspace_height,
    ),
    sidebar_presets_height: normalizeSidebarPresetsHeight(
      patch.sidebar_presets_height ?? current.sidebar_presets_height,
    ),
  };
  return {
    ...merged,
    proxy: normalizeProxy(merged.proxy),
    github_mirror: normalizeMirror(
      merged.github_mirror,
      patch.github_mirror?.url !== undefined,
    ),
  };
}

function normalizeProxy(proxy: ProxySettings): ProxySettings {
  if (proxy.mode !== "custom") {
    return proxy;
  }
  const url = proxy.custom_url;
  if (url === null || url === undefined) {
    throw appError("INVALID_INPUT", "custom proxy URL is required");
  }
  return { mode: proxy.mode, custom_url: normalizeProxyUrl(url) };
}

function normalizeMirror(
  mirror: GithubMirrorSettings,
  urlPatched: boolean,
): GithubMirrorSettings {
  const raw = mirror.url.trim().replace(/\/+$/, "");
  const candidate = !urlPatched && !isKnownMirror(raw) ? DEFAULT_GITHUB_MIRROR_URL : raw;
  const canonical = GITHUB_MIRROR_URLS.find(
    (option) =>
      option === candidate || option.replace(/^https:\/\//, "") === candidate,
  );
  if (canonical === undefined) {
    throw appError("INVALID_INPUT", "GitHub mirror must be one of the offered mirrors");
  }
  return { enabled: mirror.enabled, url: canonical };
}

function isKnownMirror(url: string): boolean {
  return GITHUB_MIRROR_URLS.includes(url);
}
