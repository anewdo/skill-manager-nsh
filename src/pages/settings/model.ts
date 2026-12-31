import type { SelectOption } from "../../components/ui";
import type { Translate } from "../../i18n";
import {
  GITHUB_MIRROR_URLS,
  normalizeMirrorUrl,
  normalizeUpdateCheckInterval,
  UPDATE_CHECK_INTERVAL_OPTIONS,
  type UpdateCheckIntervalHours,
} from "../../lib/settings";
import type { DeployMode } from "../../lib/types";

export const DEPLOY_MODES: readonly DeployMode[] = ["link", "copy"];

/** The GitHub acceleration mirrors the settings offer. */
export const MIRROR_OPTIONS: readonly SelectOption<string>[] = GITHUB_MIRROR_URLS.map(
  (value) => ({ value, label: value.replace(/^https:\/\//, "") }),
);

export type UpdateCheckIntervalOption = `${UpdateCheckIntervalHours}`;

function toOption(hours: UpdateCheckIntervalHours): UpdateCheckIntervalOption {
  return `${hours}`;
}

/** The automatic update check intervals, as the segmented control's option values. */
export const UPDATE_CHECK_INTERVALS: readonly UpdateCheckIntervalOption[] =
  UPDATE_CHECK_INTERVAL_OPTIONS.map(toOption);

export function updateCheckIntervalOption(hours: number): UpdateCheckIntervalOption {
  return toOption(normalizeUpdateCheckInterval(hours));
}

export function updateCheckIntervalHours(option: UpdateCheckIntervalOption): UpdateCheckIntervalHours {
  return normalizeUpdateCheckInterval(Number(option));
}

/** The reason a target failed to connect, without exposing the raw backend text. */
export function connectivityFailureText(t: Translate, error: string): string {
  if (error === "TIMEOUT") return t("settings.proxy.test.timeout");
  const status = /^HTTP (\d+)$/.exec(error);
  if (status !== null) {
    return t("settings.proxy.test.httpStatus", { status: status[1] });
  }
  return t("settings.proxy.test.network");
}

export { normalizeMirrorUrl };
