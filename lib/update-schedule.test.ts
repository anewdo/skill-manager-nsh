import { expect, test } from "nsh/test";
import { normalizeUpdateCheckInterval } from "./settings";
import { dueUpdateCheckIds, planUpdateChecks } from "./update-schedule";
import type { InstalledSkill, SkillSource } from "./types";

const HOUR_MS = 60 * 60 * 1000;
const NOW = 100 * HOUR_MS;

function source(overrides: Partial<SkillSource> = {}): SkillSource {
  return {
    source_type: "github",
    source_key: "github:owner/repo/skills/one",
    repository: "owner/repo",
    subpath: "skills/one",
    url: "https://github.com/owner/repo.git",
    ...overrides,
  };
}

function skill(overrides: Partial<InstalledSkill> = {}): InstalledSkill {
  return {
    id: "one",
    display_name: "one",
    root_relpath: "one",
    root_key: "one",
    source: source(),
    installed_revision: null,
    remote_revision: null,
    baseline_hash: "hash",
    current_hash: "hash",
    local_state: "clean",
    update_state: "unknown",
    update_checked_at: null,
    created_at: 1,
    updated_at: 1,
    last_error: null,
    ...overrides,
  };
}

test("selects remote Skills whose check is missing or older than the interval", () => {
  const ids = dueUpdateCheckIds(
    [
      skill({ id: "fresh", update_checked_at: NOW - 2 * HOUR_MS }),
      skill({ id: "stale", update_checked_at: NOW - 4 * HOUR_MS }),
      skill({ id: "never", update_checked_at: null }),
      skill({
        id: "local",
        source: { source_type: "folder", source_key: "folder:/tmp/one", path: "/tmp/one" },
        update_checked_at: null,
      }),
      skill({
        id: "well-known",
        source: { source_type: "well_known", source_key: "well-known:example.com/one" },
        update_checked_at: null,
      }),
    ],
    3,
    NOW,
  );

  expect(ids).toEqual(["never", "well-known", "stale"]);
});

test("an interval boundary counts as due and unsupported values fall back to three hours", () => {
  expect(normalizeUpdateCheckInterval(6)).toBe(6);
  expect(normalizeUpdateCheckInterval(0)).toBe(3);
  expect(normalizeUpdateCheckInterval(-1)).toBe(3);

  const boundary = dueUpdateCheckIds(
    [skill({ id: "boundary", update_checked_at: NOW - 3 * HOUR_MS })],
    3,
    NOW,
  );
  expect(boundary).toEqual(["boundary"]);

  const fallback = dueUpdateCheckIds(
    [skill({ id: "old", update_checked_at: NOW - 4 * HOUR_MS })],
    0,
    NOW,
  );
  expect(fallback).toEqual(["old"]);
});

test("plans due checks with session attempts, failure backoff and a startup delay", () => {
  const attempts = new Map([
    [
      "backoff",
      {
        checkedAt: NOW - 4 * HOUR_MS,
        retryAt: NOW + 30 * 60 * 1000,
        lastAttemptAt: NOW - 4 * HOUR_MS,
      },
    ],
    ["fresh", { checkedAt: NOW - 1 * HOUR_MS, retryAt: null, lastAttemptAt: NOW - 1 * HOUR_MS }],
  ]);
  const plan = planUpdateChecks(
    [
      skill({ id: "backoff", update_checked_at: null }),
      skill({ id: "fresh", update_checked_at: null }),
      skill({ id: "never", update_checked_at: null }),
    ],
    3,
    NOW,
    attempts,
    NOW + 5 * 60 * 1000,
  );
  expect(plan.ids).toEqual([]);
  expect(plan.nextAt).toBe(NOW + 5 * 60 * 1000);

  const immediate = planUpdateChecks(
    [
      skill({ id: "backoff", update_checked_at: null }),
      skill({ id: "stale", update_checked_at: NOW - 5 * HOUR_MS }),
    ],
    3,
    NOW,
    attempts,
    null,
  );
  expect(immediate.ids).toEqual(["stale"]);
  expect(immediate.nextAt).toBe(NOW + 30 * 60 * 1000);
});

test("orders due Skills by their latest attempt so failures do not starve others", () => {
  const attempts = new Map([
    [
      "failing",
      { checkedAt: null, retryAt: NOW, lastAttemptAt: NOW - 60 * 1000 },
    ],
  ]);
  const plan = planUpdateChecks(
    [
      skill({ id: "failing", display_name: "failing", update_checked_at: null }),
      skill({ id: "stale", display_name: "stale", update_checked_at: NOW - 5 * HOUR_MS }),
      skill({ id: "never", display_name: "never", update_checked_at: null }),
    ],
    3,
    NOW,
    attempts,
    null,
  );
  expect(plan.ids).toEqual(["never", "stale", "failing"]);
});
