import { expect, test } from "nsh/test";
import type { Preset } from "../lib/types";
import { reconcilePresetSelection } from "./presets";

function preset(id: string): Preset {
  return {
    id,
    name: id,
    skillIds: [],
    enabledTargets: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

test("the selected Preset stays while it exists and falls back to the first", () => {
  const presets = [preset("one"), preset("two")];
  expect(reconcilePresetSelection(presets, "two")).toBe("two");
  expect(reconcilePresetSelection(presets, "gone")).toBe("one");
  expect(reconcilePresetSelection(presets, null)).toBe("one");
  expect(reconcilePresetSelection([], "one")).toBe(null);
});
