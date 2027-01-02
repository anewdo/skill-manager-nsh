import { signal } from "nsh";
import type { LocalImportItem } from "../lib/types";

export interface NotificationInput {
  tone: "info" | "warning" | "error";
  title: string;
  message: string;
  details?: readonly string[];
  importItems?: readonly LocalImportItem[];
  retry?: () => void;
  sourceKeys?: readonly string[];
}

export type AppNotification = NotificationInput & {
  id: string;
  createdAt: number;
};

export function createNotifications() {
  const list = signal<readonly AppNotification[]>([]);
  const retrying = signal<ReadonlySet<string>>(new Set());
  let sequence = 0;

  function push(input: NotificationInput): string {
    const id = `notification-${++sequence}`;
    list.set([{ ...input, id, createdAt: Date.now() }, ...list()]);
    return id;
  }

  function update(id: string, input: NotificationInput): void {
    list.set(list().map((entry) => entry.id === id ? { ...input, id, createdAt: entry.createdAt } : entry));
  }

  function setRetrying(id: string, pending: boolean): void {
    const next = new Set(retrying());
    if (pending) next.add(id);
    else next.delete(id);
    retrying.set(next);
  }

  function dismiss(id: string): void {
    list.set(list().filter((entry) => entry.id !== id));
  }

  return {
    list: () => list(),
    retrying: () => retrying(),
    push,
    update,
    setRetrying,
    dismiss,
    clear: () => list.set([]),
  };
}
