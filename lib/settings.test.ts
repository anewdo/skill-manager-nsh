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

test("merges patches and normalizes custom proxy URLs", () => {
  const merged = normalizeSettingsPatch(settings(), {
    theme: "dark",
    proxy: { mode: "custom", custom_url: "127.0.0.1:7897" },
  });
  expect(merged.theme).toBe("dark");
  expect(merged.proxy).toEqual({ mode: "custom", custom_url: "http://127.0.0.1:7897" });

  const kept = normalizeSettingsPatch(
    settings({ proxy: { mode: "custom", custom_url: "http://127.0.0.1:7897" } }),
    { proxy: { mode: "system" } },
  );
  expect(kept.proxy).toEqual({ mode: "system", custom_url: "http://127.0.0.1:7897" });
});

test("rejects missing or invalid custom proxies", () => {
  expect(() => normalizeSettingsPatch(settings(), { proxy: { mode: "custom" } })).toThrow();
  expect(() =>
    normalizeSettingsPatch(settings(), { proxy: { mode: "custom", custom_url: "socks5://127.0.0.1:1" } }),
  ).toThrow();
  expect(() =>
    normalizeSettingsPatch(settings(), { proxy: { mode: "custom", custom_url: "http://" } }),
  ).toThrow();
});

test("normalizes known mirrors and falls back for legacy values", () => {
  const bare = normalizeSettingsPatch(settings(), {
    github_mirror: { enabled: true, url: "ghfast.top/" },
  });
  expect(bare.github_mirror).toEqual({ enabled: true, url: "https://ghfast.top" });

  const unknownPatch = () =>
    normalizeSettingsPatch(settings(), {
      github_mirror: { url: "https://example.com" },
    });
  expect(unknownPatch).toThrow();

  const legacy = normalizeSettingsPatch(
    settings({ github_mirror: { enabled: true, url: "https://unknown.example" } }),
    { language: "en" },
  );
  expect(legacy.github_mirror).toEqual({ enabled: true, url: "https://gh-proxy.com" });
});

test("merges hidden agents and agent order", () => {
  const merged = normalizeSettingsPatch(
    settings({ hidden_agents: ["codex"], agent_order: ["cursor"] }),
    { hidden_agents: ["claude_code"], agent_order: ["codex", "cursor"] },
  );
  expect(merged.hidden_agents).toEqual(["claude_code"]);
  expect(merged.agent_order).toEqual(["codex", "cursor"]);

  const kept = normalizeSettingsPatch(settings({ hidden_agents: ["codex"] }), { theme: "dark" });
  expect(kept.hidden_agents).toEqual(["codex"]);
});
