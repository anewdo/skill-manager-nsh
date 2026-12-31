import { expect, test } from "nsh/test";
import { planUpdateChecks } from "./update-schedule";
import type { InstalledSkill, SkillSource } from "./types";

const HOUR_MS = 60 * 60 * 1000;
const NOW = 100 * HOUR_MS;

function source(overrides: Partial<SkillSource> = {}): SkillSource {
  return {
    sourceType: "github",
    sourceKey: "github:owner/repo/skills/one",
    repository: "owner/repo",
    subpath: "skills/one",
    url: "https://github.com/owner/repo.git",
    ...overrides,
  };
}

function skill(overrides: Partial<InstalledSkill> = {}): InstalledSkill {
  return {
    id: "one",
    displayName: "one",
    rootRelpath: "one",
    rootKey: "one",
    source: source(),
    installedRevision: null,
    remoteRevision: null,
    baselineHash: "hash",
    protectionHash: null,
    currentHash: "hash",
    localState: "clean",
    updateState: "unknown",
    updateCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastError: null,
    ...overrides,
  };
}

test("selects remote Skills whose check is missing or older than the interval", () => {
  const plan = planUpdateChecks(
    [
      skill({ id: "fresh", updateCheckedAt: NOW - 2 * HOUR_MS }),
      skill({ id: "stale", updateCheckedAt: NOW - 4 * HOUR_MS }),
      skill({ id: "never", updateCheckedAt: null }),
      skill({
        id: "local",
        source: { sourceType: "folder", sourceKey: "folder:/tmp/one", path: "/tmp/one" },
        updateCheckedAt: null,
      }),
      skill({
        id: "well-known",
        source: { sourceType: "well_known", sourceKey: "well-known:example.com/one" },
        updateCheckedAt: null,
      }),
    ],
    3,
    NOW,
  );

  expect(plan.ids).toEqual(["never", "well-known", "stale"]);
  expect(plan.nextAt).toBe(NOW + HOUR_MS);
});

test("an interval boundary counts as due and unsupported values fall back to three hours", () => {
  const boundary = planUpdateChecks(
    [skill({ id: "boundary", updateCheckedAt: NOW - 3 * HOUR_MS })],
    3,
    NOW,
  );
  expect(boundary.ids).toEqual(["boundary"]);

  const fallback = planUpdateChecks(
    [skill({ id: "old", updateCheckedAt: NOW - 4 * HOUR_MS })],
    0,
    NOW,
  );
  expect(fallback.ids).toEqual(["old"]);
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
      skill({ id: "backoff", updateCheckedAt: null }),
      skill({ id: "fresh", updateCheckedAt: null }),
      skill({ id: "never", updateCheckedAt: null }),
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
      skill({ id: "backoff", updateCheckedAt: null }),
      skill({ id: "stale", updateCheckedAt: NOW - 5 * HOUR_MS }),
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
      skill({ id: "failing", displayName: "failing", updateCheckedAt: null }),
      skill({ id: "stale", displayName: "stale", updateCheckedAt: NOW - 5 * HOUR_MS }),
      skill({ id: "never", displayName: "never", updateCheckedAt: null }),
    ],
    3,
    NOW,
    attempts,
    null,
  );
  expect(plan.ids).toEqual(["never", "stale", "failing"]);
});
