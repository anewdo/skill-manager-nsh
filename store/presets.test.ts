import { expect, test } from "nsh/test";
import type { Preset } from "../lib/types";
import { reconcilePresetSelection } from "./presets";

function preset(id: string): Preset {
  return {
    id,
    name: id,
    skill_ids: [],
    enabled_targets: [],
    created_at: 1,
    updated_at: 1,
  };
}

test("the selected Preset stays while it exists and falls back to the first", () => {
  const presets = [preset("one"), preset("two")];
  expect(reconcilePresetSelection(presets, "two")).toBe("two");
  expect(reconcilePresetSelection(presets, "gone")).toBe("one");
  expect(reconcilePresetSelection(presets, null)).toBe("one");
  expect(reconcilePresetSelection([], "one")).toBe(null);
});
