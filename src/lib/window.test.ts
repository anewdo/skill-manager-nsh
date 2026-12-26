import { expect, test } from "nsh/test";
import { startingWindowBounds } from "./window";

test("keeps a positive window size on a small display", () => {
  const bounds = startingWindowBounds({
    origin: { x: 0, y: 0 },
    size: { width: 20, height: 20 },
  });
  expect(bounds?.size.width).toBeGreaterThanOrEqual(1);
  expect(bounds?.size.height).toBeGreaterThanOrEqual(1);
});

test("skips placement when no display is available", () => {
  expect(startingWindowBounds(null)).toBe(null);
  expect(startingWindowBounds(undefined)).toBe(null);
});
