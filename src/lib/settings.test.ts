import { expect, test } from "nsh/test";
import { normalizeSettingsPatch, normalizeUpdateCheckInterval } from "./settings";
import type { Settings } from "./types";

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    language: "zh_cn",
    theme: "system",
    proxy: { mode: "system", custom_url: null },
    github_mirror: { enabled: false, url: "https://gh-proxy.com" },
    show_market_avatars: true,
    hidden_agents: [],
    agent_order: [],
    deploy_mode: "link",
    auto_check_updates: true,
    update_check_interval_hours: 3,
    project_history: [],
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
  expect(merged.proxy).toEqual({ mode: "custom", custom_url: "http://127.0.0.1:7897" });
  expect(merged.github_mirror).toEqual({ enabled: true, url: "https://ghfast.top" });
  expect(merged.hidden_agents).toEqual(["claude_code"]);
  expect(merged.agent_order).toEqual(["codex", "cursor"]);
  expect(merged.auto_check_updates).toBe(true);
  expect(merged.update_check_interval_hours).toBe(3);

  const updated = normalizeSettingsPatch(settings(), {
    auto_check_updates: false,
    update_check_interval_hours: 24,
  });
  expect(updated.auto_check_updates).toBe(false);
  expect(updated.update_check_interval_hours).toBe(24);

  const kept = normalizeSettingsPatch(
    settings({
      proxy: { mode: "custom", custom_url: "http://127.0.0.1:7897" },
      github_mirror: { enabled: true, url: "https://unknown.example" },
      hidden_agents: ["codex"],
      agent_order: ["cursor"],
    }),
    { language: "en" },
  );
  expect(kept.proxy).toEqual({ mode: "custom", custom_url: "http://127.0.0.1:7897" });
  expect(kept.github_mirror).toEqual({ enabled: true, url: "https://gh-proxy.com" });
  expect(kept.hidden_agents).toEqual(["codex"]);
  expect(kept.agent_order).toEqual(["cursor"]);
});

test("normalizes the remembered project history", () => {
  const patched = normalizeSettingsPatch(settings(), {
    project_history: [" /work/b ", "/work/a", "/work/b", "   "],
  });
  expect(patched.project_history).toEqual(["/work/b", "/work/a"]);

  const kept = normalizeSettingsPatch(settings({ project_history: ["/work/app"] }), {
    language: "en",
  });
  expect(kept.project_history).toEqual(["/work/app"]);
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
    settings({ update_check_interval_hours: 48 }),
    { language: "en" },
  );
  expect(repaired.update_check_interval_hours).toBe(3);

  const patched = normalizeSettingsPatch(settings(), { update_check_interval_hours: 48 });
  expect(patched.update_check_interval_hours).toBe(3);
});
