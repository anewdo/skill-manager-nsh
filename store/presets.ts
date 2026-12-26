import type { Preset } from "../lib/types";

/** The Preset page shows: the current one while it exists, else the first. */
export function reconcilePresetSelection(
  presets: readonly Preset[],
  current: string | null,
): string | null {
  if (current !== null && presets.some((preset) => preset.id === current)) {
    return current;
  }
  return presets[0]?.id ?? null;
}
