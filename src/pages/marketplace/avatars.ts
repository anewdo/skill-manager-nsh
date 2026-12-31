import { signal } from "nsh";
import { HttpNative } from "skills-manager-nsh-native";

interface AvatarWaiter {
  finish(url: string | null): void;
}

interface AvatarRequest {
  owner: string;
  started: boolean;
  waiters: Set<AvatarWaiter>;
}

export type MarketAvatars = ReturnType<typeof createMarketAvatars>;

export function createMarketAvatars(fetch: (owner: string) => Promise<string> = (owner) => HttpNative.avatar(owner)) {
  const pending = new Map<string, AvatarRequest>();
  const queue: AvatarRequest[] = [];
  const failures = signal<ReadonlySet<string>>(new Set());
  const generation = signal(0);
  let running = 0;
  const normalize = (owner: string) => owner.trim().toLowerCase();

  async function run(request: AvatarRequest): Promise<void> {
    let url: string | null = null;
    let failed = false;
    try {
      if (request.waiters.size > 0) url = await fetch(request.owner);
    } catch {
      failed = true;
    } finally {
      pending.delete(request.owner);
      running -= 1;
      if (failed && request.waiters.size > 0) failures.set(new Set([...failures(), request.owner]));
      for (const waiter of [...request.waiters]) waiter.finish(url);
      pump();
    }
  }

  function pump(): void {
    while (running < 4 && queue.length > 0) {
      const request = queue.shift()!;
      if (request.waiters.size === 0) continue;
      request.started = true;
      running += 1;
      void Promise.resolve().then(() => run(request));
    }
  }

  function load(value: string, cancellation: AbortSignal): Promise<string | null> {
    const owner = normalize(value);
    if (cancellation.aborted || failures().has(owner)) return Promise.resolve(null);
    let request = pending.get(owner);
    if (request === undefined) {
      request = { owner, started: false, waiters: new Set() };
      pending.set(owner, request);
      queue.push(request);
    }
    const current = request;
    return new Promise((resolve) => {
      const waiter: AvatarWaiter = {
        finish(url) {
          cancellation.removeEventListener("abort", cancel);
          current.waiters.delete(waiter);
          resolve(url);
        },
      };
      function cancel(): void {
        waiter.finish(null);
        if (!current.started && current.waiters.size === 0) {
          pending.delete(owner);
          queue.splice(queue.indexOf(current), 1);
        }
      }
      current.waiters.add(waiter);
      cancellation.addEventListener("abort", cancel, { once: true });
      pump();
    });
  }

  function failed(owner: string, version: number): void {
    owner = normalize(owner);
    if (version !== generation()) return;
    failures.set(new Set([...failures(), owner]));
  }

  function retry(): void {
    failures.set(new Set());
    generation.update((value) => value + 1);
  }

  return { load, failed, retry, generation, isFailed: (owner: string) => failures().has(normalize(owner)) };
}
