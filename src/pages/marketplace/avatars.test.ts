import { expect, test } from "nsh/test";
import { createMarketAvatars } from "./avatars";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function pendingFetch() {
  const calls: string[] = [];
  const waiting = new Map<string, { resolve(url: string): void; reject(error: unknown): void }>();
  const avatars = createMarketAvatars((owner) => {
    calls.push(owner);
    return new Promise<string>((resolve, reject) => waiting.set(owner, { resolve, reject }));
  });
  return { avatars, calls, waiting };
}

test("avatar consumers share normalized owners while downloads stay within four requests", async () => {
  const { avatars, calls, waiting } = pendingFetch();
  const first = avatars.load(" VERCEL-LABS ", new AbortController().signal);
  const second = avatars.load("vercel-labs", new AbortController().signal);
  const others = ["anthropics", "mattpocock", "openai", "obra"].map((owner) =>
    avatars.load(owner, new AbortController().signal));
  await settle();
  expect(calls).toEqual(["vercel-labs", "anthropics", "mattpocock", "openai"]);
  waiting.get("vercel-labs")!.resolve("data:image/png;base64,vercel");
  expect(await first).toBe("data:image/png;base64,vercel");
  expect(await second).toBe("data:image/png;base64,vercel");
  await settle();
  expect(calls).toEqual(["vercel-labs", "anthropics", "mattpocock", "openai", "obra"]);
  for (const owner of ["anthropics", "mattpocock", "openai", "obra"]) waiting.get(owner)!.resolve(owner);
  await Promise.all(others);
});

test("unused queued owners and requests cancelled before dispatch do not reach native HTTP", async () => {
  const { avatars, calls, waiting } = pendingFetch();
  const cancelled = new AbortController();
  const unused = avatars.load("unused", cancelled.signal);
  cancelled.abort();
  expect(await unused).toBeNull();
  await settle();
  expect(calls).toEqual([]);

  const active = ["one", "two", "three", "four"].map((owner) =>
    avatars.load(owner, new AbortController().signal));
  const queued = new AbortController();
  const removed = avatars.load("queued", queued.signal);
  queued.abort();
  expect(await removed).toBeNull();
  await settle();
  expect(calls).toEqual(["one", "two", "three", "four"]);
  for (const owner of calls) waiting.get(owner)!.resolve(owner);
  await Promise.all(active);
  await settle();
  expect(calls).toEqual(["one", "two", "three", "four"]);
});

test("one recycled consumer cannot cancel another owner's shared avatar demand", async () => {
  const { avatars, calls, waiting } = pendingFetch();
  const old = new AbortController();
  const oldImage = avatars.load("owner-a", old.signal);
  const shared = avatars.load("owner-a", new AbortController().signal);
  await settle();
  old.abort();
  const current = avatars.load("owner-b", new AbortController().signal);
  expect(await oldImage).toBeNull();
  await settle();
  waiting.get("owner-a")!.resolve("avatar-a");
  expect(await shared).toBe("avatar-a");
  waiting.get("owner-b")!.resolve("avatar-b");
  expect(await current).toBe("avatar-b");
  expect(calls).toEqual(["owner-a", "owner-b"]);
  avatars.failed("owner-a", avatars.generation());
  expect(avatars.isFailed("owner-a")).toBe(true);
  expect(avatars.isFailed("owner-b")).toBe(false);
});

test("failed avatars remain placeholders until refresh and ignore old image errors after retry", async () => {
  let calls = 0;
  const avatars = createMarketAvatars(async () => {
    calls += 1;
    if (calls === 1) throw new Error("offline");
    return "data:image/png;base64,retry";
  });
  expect(await avatars.load("owner", new AbortController().signal)).toBeNull();
  expect(avatars.isFailed("OWNER")).toBe(true);
  expect(await avatars.load("owner", new AbortController().signal)).toBeNull();
  expect(calls).toBe(1);
  const previous = avatars.generation();
  avatars.retry();
  expect(await avatars.load("owner", new AbortController().signal)).toBe("data:image/png;base64,retry");
  expect(calls).toBe(2);
  avatars.failed("owner", previous);
  expect(avatars.isFailed("owner")).toBe(false);
  avatars.failed("owner", avatars.generation());
  expect(avatars.isFailed("owner")).toBe(true);
});

test("completed requests release their slot before a new consumer reads the disk cache", async () => {
  let calls = 0;
  const avatars = createMarketAvatars(async () => `data:image/png;base64,${++calls}`);
  expect(await avatars.load("owner", new AbortController().signal)).toBe("data:image/png;base64,1");
  expect(await avatars.load("owner", new AbortController().signal)).toBe("data:image/png;base64,2");
  expect(calls).toBe(2);
});
