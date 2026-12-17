import { expect, test } from "nsh/test";
import type { DeploymentCandidate } from "../../lib/types";
import {
  applyOutcome,
  candidateKey,
  clearAgentOptimistic,
  clearOptimistic,
  filterCandidates,
  rowsFor,
  setOptimistic,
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

test("a failed write drops only its own optimistic value", () => {
  const key = candidateKey("claude", "one");
  const other = candidateKey("codex", "one");
  const values = setOptimistic(setOptimistic({}, key, true), other, true);

  const reverted = clearOptimistic(values, key);
  expect(reverted[key]).toBeUndefined();
  expect(reverted[other]).toBe(true);
});

test("a fresh snapshot clears settled values but keeps a row still writing", () => {
  const agentKey = "claude";
  const settled = candidateKey(agentKey, "one");
  const writing = candidateKey(agentKey, "two");
  const elsewhere = candidateKey("codex", "one");
  const values = {
    [settled]: true,
    [writing]: false,
    [elsewhere]: true,
  };

  const cleared = clearAgentOptimistic(values, agentKey, new Set([writing]));
  expect(cleared[settled]).toBeUndefined();
  expect(cleared[writing]).toBe(false);
  expect(cleared[elsewhere]).toBe(true);
});

test("rows read the optimistic value of the row they belong to", () => {
  const rows = rowsFor(
    [candidate("one"), candidate("two", { state: "deployed" })],
    "claude",
    { "claude::one": true },
    {},
    new Set(["claude::two"]),
    false,
    "link",
  );
  expect(rows[0].switch.checked).toBe(true);
  expect(rows[0].switch.disabled).toBe(false);
  expect(rows[1].switch.checked).toBe(true);
  expect(rows[1].switch.disabled).toBe(true);
});

test("rows default to the saved mode and follow a per-skill choice", () => {
  const rows = rowsFor(
    [
      candidate("one"),
      candidate("two", { state: "deployed", mode: "copy" }),
      candidate("three"),
    ],
    "claude",
    {},
    { "claude::three": "copy" },
    new Set(),
    false,
    "link",
  );
  expect(rows[0].mode).toBe("link");
  expect(rows[1].mode).toBe("copy");
  expect(rows[2].mode).toBe("copy");
  expect(rows[2].modeDisabled).toBe(false);
  expect(rows[1].modeDisabled).toBe(true);
});

test("retracting keeps the mode the row was deployed with", () => {
  const retracted = applyOutcome(
    [candidate("one", { state: "deployed", mode: "copy" })],
    {
      agent_key: "claude",
      skill_id: "one",
      enabled: false,
      mode: "copy",
      changed: true,
    },
  );
  expect(retracted[0].state).toBe("available");
  expect(retracted[0].mode).toBeUndefined();
});

test("a committed outcome updates only the Skill it names", () => {
  const changed = applyOutcome(
    [candidate("one"), candidate("two", { state: "deployed", mode: "link" })],
    {
      agent_key: "claude",
      skill_id: "one",
      enabled: true,
      mode: "copy",
      changed: true,
    },
  );
  expect(changed[0].state).toBe("deployed");
  expect(changed[0].mode).toBe("copy");
  expect(changed[1].state).toBe("deployed");
  expect(changed[1].mode).toBe("link");
});
