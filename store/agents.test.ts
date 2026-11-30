import { expect, test } from "nsh/test";
import type { AgentSummary } from "../lib/types";
import { reconcileSelection } from "./agents";

function agent(key: string, visible = true): AgentSummary {
  return {
    key,
    display_name: key,
    is_custom: false,
    enabled: true,
    detected: true,
    configured: false,
    visible,
    main_path: `/home/${key}`,
    skills_path: `/home/${key}/skills`,
    path_exists: true,
    mode: null,
  };
}

test("the selection follows the visible Agents and disappears when all are hidden", () => {
  const agents = [agent("claude_code"), agent("codex"), agent("cursor")];

  expect(reconcileSelection(agents, "codex")).toBe("codex");
  expect(reconcileSelection(agents, "gemini_cli")).toBe("claude_code");
  expect(reconcileSelection(agents, null)).toBe("claude_code");
  expect(
    reconcileSelection(
      [agent("claude_code", false), agent("codex"), agent("cursor", false)],
      "claude_code",
    ),
  ).toBe("codex");
  expect(
    reconcileSelection(
      agents.map((item) => ({ ...item, visible: false })),
      "codex",
    ),
  ).toBe(null);
});
