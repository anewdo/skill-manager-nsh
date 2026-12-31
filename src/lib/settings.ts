import { appError } from "./errors";
import { pathKey } from "./paths";
import type {
  GithubMirrorSettings,
  ProxySettings,
  Settings,
  SettingsPatch,
} from "./types";

/** The GitHub acceleration mirrors the settings offer. */
export const GITHUB_MIRROR_URLS: readonly string[] = [
  "https://gh-proxy.com",
  "https://gh-proxy.org",
  "https://ghproxy.net",
  "https://fastgit.cc",
  "https://gh.monlor.com",
];

export const DEFAULT_GITHUB_MIRROR_URL = GITHUB_MIRROR_URLS[0];

/** The automatic update check intervals the settings offer, in hours. */
export const UPDATE_CHECK_INTERVAL_OPTIONS = [3, 6, 12, 24, 72] as const;

export type UpdateCheckIntervalHours = (typeof UPDATE_CHECK_INTERVAL_OPTIONS)[number];

export const DEFAULT_UPDATE_CHECK_INTERVAL_HOURS: UpdateCheckIntervalHours = 3;

/** The most project roots kept in the Workspace page's history. */
const MAX_PROJECT_HISTORY = 20;

export function isUpdateCheckIntervalHours(value: number): value is UpdateCheckIntervalHours {
  return (UPDATE_CHECK_INTERVAL_OPTIONS as readonly number[]).includes(value);
}

/** The interval when it is one the settings offer, otherwise the default. */
export function normalizeUpdateCheckInterval(value: number): UpdateCheckIntervalHours {
  return isUpdateCheckIntervalHours(value) ? value : DEFAULT_UPDATE_CHECK_INTERVAL_HOURS;
}

/** Keeps the chosen option, falling back to the first one for unknown saved URLs. */
export function normalizeMirrorUrl(url: string): string {
  return url === "auto" || GITHUB_MIRROR_URLS.includes(url) ? url : DEFAULT_GITHUB_MIRROR_URL;
}

/** Keeps the remembered project roots in order, trimmed and without duplicates. */
export function normalizeProjectHistory(list: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const path = raw.trim();
    if (path.length === 0) {
      continue;
    }
    const key = pathKey(path);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(path);
    if (result.length >= MAX_PROJECT_HISTORY) {
      break;
    }
  }
  return result;
}

/** Validates and stores a custom proxy URL with an explicit scheme. */
export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw appError("INVALID_INPUT", "custom proxy URL is required");
  }
  const withScheme = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    throw appError("INVALID_INPUT", "custom proxy URL is invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw appError("INVALID_INPUT", "custom proxy URL is invalid");
  }
  if (
    !["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol) ||
    parsed.hostname.length === 0 ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw appError("INVALID_INPUT", "custom proxy must be an HTTP(S) or SOCKS5 URL with a host and no path, query or fragment");
  }
  if ((parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") && parsed.port === "") {
    parsed.port = "1080";
    return parsed.toString();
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
      customUrl:
        patch.proxy?.custom_url !== undefined
          ? patch.proxy.custom_url
          : current.proxy.customUrl,
    },
    githubMirror: {
      enabled: patch.github_mirror?.enabled ?? current.githubMirror.enabled,
      url:
        patch.github_mirror?.url !== undefined
          ? patch.github_mirror.url
          : current.githubMirror.url,
    },
    showMarketAvatars: patch.show_market_avatars ?? current.showMarketAvatars,
    hiddenAgents:
      patch.hidden_agents !== undefined
        ? [...patch.hidden_agents]
        : [...current.hiddenAgents],
    agentOrder:
      patch.agent_order !== undefined ? [...patch.agent_order] : [...current.agentOrder],
    deployMode: patch.deploy_mode ?? current.deployMode,
    autoCheckUpdates: patch.auto_check_updates ?? current.autoCheckUpdates,
    updateCheckIntervalHours: normalizeUpdateCheckInterval(
      patch.update_check_interval_hours ?? current.updateCheckIntervalHours,
    ),
    projectHistory: normalizeProjectHistory(
      patch.project_history ?? current.projectHistory,
    ),
  };
  return {
    ...merged,
    proxy: normalizeProxy(merged.proxy),
    githubMirror: normalizeMirror(
      merged.githubMirror,
      patch.github_mirror?.url !== undefined,
    ),
  };
}

function normalizeProxy(proxy: ProxySettings): ProxySettings {
  if (proxy.mode !== "custom") {
    return proxy;
  }
  const url = proxy.customUrl;
  if (url === null || url === undefined) {
    throw appError("INVALID_INPUT", "custom proxy URL is required");
  }
  return { mode: proxy.mode, customUrl: normalizeProxyUrl(url) };
}

function normalizeMirror(
  mirror: GithubMirrorSettings,
  urlPatched: boolean,
): GithubMirrorSettings {
  const raw = mirror.url.trim().replace(/\/+$/, "");
  if (raw === "auto") {
    return { enabled: mirror.enabled, url: raw };
  }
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
