import { signal } from "nsh";
import type { ToastMessage } from "../components/ui";

export type { ToastMessage } from "../components/ui";
export type ToastTone = ToastMessage["tone"];

export function createToasts() {
  const message = signal<ToastMessage | null>(null);
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function push(tone: ToastTone, text: string, durationMs = 2800): void {
    if (timer !== undefined) clearTimeout(timer);
    const current = message();
    const id = current?.tone === tone && current.message === text
      ? current.id
      : `toast-${++sequence}`;
    if (id !== current?.id) message.set({ id, tone, message: text });
    timer = setTimeout(() => {
      timer = undefined;
      message.set(null);
    }, durationMs);
  }

  return { message: () => message(), push };
}
