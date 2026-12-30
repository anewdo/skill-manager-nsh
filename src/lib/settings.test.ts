import { expect, test } from "nsh/test";
import { normalizeSettingsPatch, normalizeUpdateCheckInterval } from "./settings";
import type { Settings } from "./types";

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    language: "zh_cn",
    theme: "system",
    proxy: { mode: "system", customUrl: null },
    githubMirror: { enabled: false, url: "https://gh-proxy.com" },
    showMarketAvatars: true,
    hiddenAgents: [],
    agentOrder: [],
    deployMode: "link",
    autoCheckUpdates: true,
    updateCheckIntervalHours: 3,
    projectHistory: [],
    ...overrides,
  };
}

test("merges patches and normalizes proxies, mirrors and agent preferences", () => {
  const merged = normalizeSettingsPatch(settings(), {
    theme: "dark",
    proxy: { mode: "custom", custom_url: "127.0.0.1:7897" },
    github_mirror: { enabled: true, url: "ghfast.top/" },
    hidden_agents: ["claude_code"],
    agent_order: ["codex", "cursor"],
  });
  expect(merged.theme).toBe("dark");
  expect(merged.proxy).toEqual({ mode: "custom", customUrl: "http://127.0.0.1:7897" });
  expect(merged.githubMirror).toEqual({ enabled: true, url: "https://ghfast.top" });
  expect(merged.hiddenAgents).toEqual(["claude_code"]);
  expect(merged.agentOrder).toEqual(["codex", "cursor"]);
  expect(merged.autoCheckUpdates).toBe(true);
  expect(merged.updateCheckIntervalHours).toBe(3);

  const updated = normalizeSettingsPatch(settings(), {
    auto_check_updates: false,
    update_check_interval_hours: 24,
  });
  expect(updated.autoCheckUpdates).toBe(false);
  expect(updated.updateCheckIntervalHours).toBe(24);

  const kept = normalizeSettingsPatch(
    settings({
      proxy: { mode: "custom", customUrl: "http://127.0.0.1:7897" },
      githubMirror: { enabled: true, url: "https://unknown.example" },
      hiddenAgents: ["codex"],
      agentOrder: ["cursor"],
    }),
    { language: "en" },
  );
  expect(kept.proxy).toEqual({ mode: "custom", customUrl: "http://127.0.0.1:7897" });
  expect(kept.githubMirror).toEqual({ enabled: true, url: "https://gh-proxy.com" });
  expect(kept.hiddenAgents).toEqual(["codex"]);
  expect(kept.agentOrder).toEqual(["cursor"]);
});

test("normalizes the remembered project history", () => {
  const patched = normalizeSettingsPatch(settings(), {
    project_history: [" /work/b ", "/work/a", "/work/b", "   "],
  });
  expect(patched.projectHistory).toEqual(["/work/b", "/work/a"]);

  const kept = normalizeSettingsPatch(settings({ projectHistory: ["/work/app"] }), {
    language: "en",
  });
  expect(kept.projectHistory).toEqual(["/work/app"]);
});

test("rejects missing or invalid custom proxies and unknown mirrors", () => {
  expect(() => normalizeSettingsPatch(settings(), { proxy: { mode: "custom" } })).toThrow();
  expect(() =>
    normalizeSettingsPatch(settings(), {
      proxy: { mode: "custom", custom_url: "socks5://127.0.0.1:1" },
    }),
  ).toThrow();
  expect(() =>
    normalizeSettingsPatch(settings(), { proxy: { mode: "custom", custom_url: "http://" } }),
  ).toThrow();
  expect(() =>
    normalizeSettingsPatch(settings(), {
      github_mirror: { url: "https://example.com" },
    }),
  ).toThrow();
});

test("normalizes stored and patched update check intervals", () => {
  expect(normalizeUpdateCheckInterval(72)).toBe(72);
  expect(normalizeUpdateCheckInterval(0)).toBe(3);
  expect(normalizeUpdateCheckInterval(48)).toBe(3);

  const repaired = normalizeSettingsPatch(
    settings({ updateCheckIntervalHours: 48 }),
    { language: "en" },
  );
  expect(repaired.updateCheckIntervalHours).toBe(3);

  const patched = normalizeSettingsPatch(settings(), { update_check_interval_hours: 48 });
  expect(patched.updateCheckIntervalHours).toBe(3);
});
