import { expect, test } from "nsh/test";
import { normalizeSettingsPatch } from "./settings";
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
