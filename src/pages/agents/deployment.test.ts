import { expect, test } from "nsh/test";
import type { DeploymentCandidate } from "../../lib/types";
import {
  applyOutcome,
  candidateKey,
  filterCandidates,
  rowsFor,
  switchState,
} from "./deployment";

function candidate(
  id: string,
  overrides: Partial<DeploymentCandidate> = {},
): DeploymentCandidate {
  return {
    skill_id: id,
    display_name: id,
    state: "available",
    ...overrides,
  };
}

test("a switch shows deployed, available and blocked entries differently", () => {
  const deployed = switchState(candidate("one", { state: "deployed" }), undefined, false, false);
  expect(deployed).toEqual({ checked: true, disabled: false, reason: null });

  const available = switchState(candidate("two"), undefined, false, false);
  expect(available).toEqual({ checked: false, disabled: false, reason: null });

  const blocked = switchState(
    candidate("three", { state: "blocked", reason: "name_conflict" }),
    undefined,
    false,
    false,
  );
  expect(blocked).toEqual({
    checked: false,
    disabled: true,
    reason: "name_conflict",
  });
});

test("an anomalous record keeps its withdrawal entry and clears its warning after commit", () => {
  const entry = candidate("one", { state: "deployed", mode: "link", anomaly: "entry_differs" });
  expect(switchState(entry, undefined, false, false)).toEqual({ checked: true, disabled: false, reason: null });
  const [settled] = applyOutcome([entry], { agentKey: "agent", skillId: "one", enabled: false, changed: true });
  expect(settled.state).toBe("available");
  expect(settled.anomaly).toBeUndefined();
});

test("a pending row locks at the value the user just chose", () => {
  const key = candidateKey("claude", "one");
  expect(switchState(candidate("one"), true, true, false)).toEqual({
    checked: true,
    disabled: true,
    reason: null,
  });
  expect(key).toBe("claude::one");
});

test("a paused Agent closes every switch and says why", () => {
  const state = switchState(candidate("one", { state: "deployed" }), undefined, false, true);
  expect(state).toEqual({ checked: true, disabled: true, reason: "paused" });
});

test("search matches a name, an id and a detail", () => {
  const entries = [
    candidate("alpha", { display_name: "Alpha Skill" }),
    candidate("beta", { state: "blocked", reason: "foreign_link", detail: "/elsewhere" }),
  ];
  expect(filterCandidates(entries, "  ALPHA ").map((item) => item.skill_id)).toEqual(["alpha"]);
  expect(filterCandidates(entries, "elsewhere").map((item) => item.skill_id)).toEqual(["beta"]);
  expect(filterCandidates(entries, "missing")).toEqual([]);
});

test("rows read the optimistic value of the row they belong to", () => {
  const rows = rowsFor(
    [candidate("one"), candidate("two", { state: "deployed" })],
    "claude",
    {},
    { "claude::one": { next: true, mode: "copy" }, "claude::two": { next: false, mode: "link" } },
    new Set(),
    false,
    "link",
    false,
  );
  expect(rows[0].switch.checked).toBe(true);
  expect(rows[0].switch.disabled).toBe(true);
  expect(rows[1].switch.checked).toBe(false);
  expect(rows[1].switch.disabled).toBe(true);
});


test("pending modes survive new snapshots while deployed modes override unsubmitted choices", () => {
  const rows = rowsFor([
    candidate("one"),
    candidate("two", { state: "deployed", mode: "link" }),
    candidate("three"),
  ], "project", { "project::two": "copy" },
  { "project::one": { next: true, mode: "copy" } }, new Set(), false, "link", false);
  expect(rows.map((row) => [row.key, row.mode, row.modeDisabled])).toEqual([
    ["project::one", "copy", true], ["project::two", "link", true], ["project::three", "link", false],
  ]);
});

test("required validation blocks a row without adding a paused reason", () => {
  const [row] = rowsFor([candidate("one")], "agent", {}, {}, new Set(), false, "link", true);
  expect(row.switch).toEqual({ checked: false, disabled: true, reason: null });
  expect(row.modeDisabled).toBe(true);
});
