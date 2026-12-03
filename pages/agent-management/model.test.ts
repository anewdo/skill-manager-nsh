import { expect, test } from "nsh/test";
import { translate } from "../../i18n";
import type { AppError } from "../../lib/types";
import { abbreviateHome, agentDeleteError, agentFieldError } from "./model";

const text = translate("zh_cn");

function error(
  code: AppError["code"],
  details?: Record<string, unknown>,
  message = "refused",
): AppError {
  return { code, message, retryable: false, details };
}

test("other failures stay form-level and keep the backend sentence", () => {
  expect(agentFieldError(error("DATABASE", undefined, "disk full"), text)).toEqual({
    field: "form",
    message: "disk full",
  });
  expect(agentFieldError(error("INVALID_INPUT", { reason: "other" }), text)).toEqual({
    field: "form",
    message: "refused",
  });
});

test("a home directory under the platform home is written with ~", () => {
  expect(abbreviateHome("/home/me/.claude/skills", "/home/me")).toBe("~/.claude/skills");
  expect(abbreviateHome("/home/me", "/home/me")).toBe("~");
  expect(abbreviateHome("/home/meadow/skills", "/home/me")).toBe("/home/meadow/skills");
  expect(abbreviateHome("/home/me/skills", null)).toBe("/home/me/skills");
});

test("a refused deletion explains remaining deployments", () => {
  expect(agentDeleteError(error("CONFLICT", { reason: "deployments_exist" }), text)).toBe(
    "该 Agent 的全局工作区仍有本应用部署的 Skill，需先移除这些部署才能删除。",
  );
  expect(agentDeleteError(error("CONFLICT", { reason: "other" }), text)).toBeNull();
  expect(agentDeleteError(error("DATABASE", undefined, "disk full"), text)).toBeNull();
});
