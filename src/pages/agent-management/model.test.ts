import { expect, test } from "nsh/test";
import { translate } from "../../i18n";
import type { AppError } from "../../lib/types";
import {
  abbreviateHome,
  agentDeleteError,
  agentFieldError,
  dragScrollSpeed,
  dragSlot,
  DRAG_SCROLL_MAX,
  type DragGrid,
} from "./model";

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
    text("agents.deleteBlocked"),
  );
  expect(agentDeleteError(error("CONFLICT", { reason: "other" }), text)).toBeNull();
  expect(agentDeleteError(error("DATABASE", undefined, "disk full"), text)).toBeNull();
});

const grid: DragGrid = {
  viewportLeft: 0,
  viewportTop: 100,
  scrollOffset: 0,
  columns: 2,
  cardWidth: 264,
  cardHeight: 166,
  count: 5,
};

test("a dragged card takes the slot whose center it passes", () => {
  // Column centers sit at 156 and 432, their midpoint at 294.
  expect(dragSlot(156, 183, grid)).toBe(0);
  expect(dragSlot(294, 183, grid)).toBe(1);
  expect(dragSlot(295, 183, grid)).toBe(1);
  // Row centers sit at 183 and 361, their midpoint at 272.
  expect(dragSlot(156, 272, grid)).toBe(2);
  expect(dragSlot(432, 361, grid)).toBe(3);
});

test("a dragged card's slot follows the scroll and stops at the grid's ends", () => {
  expect(dragSlot(156, 183, { ...grid, scrollOffset: 178 })).toBe(2);
  expect(dragSlot(-400, -400, grid)).toBe(0);
  expect(dragSlot(4000, 4000, grid)).toBe(4);
});

test("the viewport's edge scrolls a drag, faster the deeper the pointer goes", () => {
  expect(dragScrollSpeed(50, 100, 800)).toBe(-DRAG_SCROLL_MAX);
  expect(dragScrollSpeed(132, 100, 800)).toBe(-DRAG_SCROLL_MAX / 2);
  expect(dragScrollSpeed(400, 100, 800)).toBe(0);
  expect(dragScrollSpeed(768, 100, 800)).toBe(DRAG_SCROLL_MAX / 2);
  expect(dragScrollSpeed(900, 100, 800)).toBe(DRAG_SCROLL_MAX);
});
