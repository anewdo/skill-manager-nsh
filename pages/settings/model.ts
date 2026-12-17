import type { SelectOption } from "../../components/ui";
import type { DeployMode } from "../../lib/types";

export const DEPLOY_MODES: readonly DeployMode[] = ["link", "copy"];

/** The GitHub acceleration mirrors the settings offer. */
export const MIRROR_OPTIONS: readonly SelectOption<string>[] = [
  { value: "https://gh-proxy.com", label: "gh-proxy.com" },
  { value: "https://ghfast.top", label: "ghfast.top" },
  { value: "https://ghproxy.net", label: "ghproxy.net" },
  { value: "https://ghproxy.cc", label: "ghproxy.cc" },
  { value: "https://hub.gitmirror.com", label: "hub.gitmirror.com" },
];

export const DEFAULT_MIRROR_URL = MIRROR_OPTIONS[0].value;

/** Keeps the chosen option, falling back to the first one for unknown saved URLs. */
export function normalizeMirrorUrl(url: string): string {
  return MIRROR_OPTIONS.some((option) => option.value === url) ? url : DEFAULT_MIRROR_URL;
}
