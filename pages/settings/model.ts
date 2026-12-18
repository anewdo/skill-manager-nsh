import type { SelectOption } from "../../components/ui";
import {
  GITHUB_MIRROR_URLS,
  normalizeMirrorUrl,
} from "../../lib/settings";
import type { DeployMode } from "../../lib/types";

export const DEPLOY_MODES: readonly DeployMode[] = ["link", "copy"];

/** The GitHub acceleration mirrors the settings offer. */
export const MIRROR_OPTIONS: readonly SelectOption<string>[] = GITHUB_MIRROR_URLS.map(
  (value) => ({ value, label: value.replace(/^https:\/\//, "") }),
);

export { normalizeMirrorUrl };
