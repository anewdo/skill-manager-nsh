import { expect, test } from "nsh/test";
import { createToasts } from "./toasts";

test("toast replacement and repeated messages reset the single expiry timer", () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map<number, { run: () => void; delay: number }>();
  let sequence = 0;
  globalThis.setTimeout = (handler, delay) => {
    timers.set(++sequence, { run: handler, delay: delay ?? 0 });
    return sequence;
  };
  globalThis.clearTimeout = (id) => { if (id !== undefined) timers.delete(id); };
  try {
    const toasts = createToasts();
    expect(toasts.message()).toBeNull();
    toasts.push("success", "saved");
    const first = toasts.message();
    expect(timers.get(1)?.delay).toBe(2800);
    toasts.push("success", "saved");
    expect(toasts.message()).toBe(first);
    expect(timers.has(1)).toBe(false);
    expect(timers.size).toBe(1);
    toasts.push("info", "renamed", 4000);
    expect(toasts.message()?.message).toBe("renamed");
    expect(toasts.message()?.id === first?.id).toBe(false);
    expect(timers.has(2)).toBe(false);
    expect(timers.get(3)?.delay).toBe(4000);
    timers.get(3)?.run();
    expect(toasts.message()).toBeNull();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});
