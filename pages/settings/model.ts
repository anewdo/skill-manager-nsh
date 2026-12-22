import type { SelectOption } from "../../components/ui";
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

export { normalizeMirrorUrl };
