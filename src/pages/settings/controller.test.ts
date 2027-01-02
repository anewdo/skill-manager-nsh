import { expect, test } from "nsh/test";
import { HttpNative, StoreNative } from "skills-manager-nsh-native";
import { appError } from "../../lib/errors";
import type { ConnectivityCheck, Settings } from "../../lib/types";
import { createAppStore } from "../../store";
import { createSettingsController } from "./controller";

function settings(): Settings {
  return {
    language: "zh_cn", theme: "system", proxy: { mode: "system", customUrl: null },
    githubMirror: { enabled: false, url: "https://gh-proxy.com" }, showMarketAvatars: true,
    hiddenAgents: [], agentOrder: [], deployMode: "link", autoCheckUpdates: true,
    updateCheckIntervalHours: 3, projectHistory: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const check: ConnectivityCheck = { target: "github", mirrorUrl: null, ok: true, latencyMs: 12, error: null };

test("scheduling or cancelling a move keeps the active data directory until restart", async () => {
  const schedule = StoreNative.scheduleDataDirectory;
  const store = createAppStore();
  const current = "D:/isolated";
  const target = "E:/新目录";
  store.dataDirectory.set({ current, pending: null, relinkPending: false });
  const c = createSettingsController(store);
  try {
    StoreNative.scheduleDataDirectory = async (path) => path ?? null;
    await c.scheduleDirectory(target);
    expect(store.dataDirectory()?.current).toBe(current);
    expect(store.dataDirectory()?.pending).toBe(target);
    StoreNative.scheduleDataDirectory = async () => { throw appError("INVALID_PATH", "not empty"); };
    await c.scheduleDirectory("D:/other");
    expect(store.dataDirectory()?.pending).toBe(target);
    expect(c.directoryError()).toBe(store.text("settings.data.invalid"));
    StoreNative.scheduleDataDirectory = async (path) => path ?? null;
    await c.scheduleDirectory(null);
    expect(store.dataDirectory()).toEqual({ current, pending: null, relinkPending: false });
  } finally {
    StoreNative.scheduleDataDirectory = schedule;
  }
});

test("connectivity waits for saved settings and passes the full-route flag", async () => {
  const original = { probe: HttpNative.testConnectivity, save: StoreNative.saveSettings };
  const saved = deferred<Settings>();
  const requests: boolean[] = [];
  const store = createAppStore();
  store.settings.set(settings());
  StoreNative.saveSettings = async () => saved.promise;
  HttpNative.testConnectivity = async (all) => { requests.push(all); return [check]; };
  try {
    const c = createSettingsController(store);
    const saving = c.setMirrorUrl("auto");
    const testing = c.testConnectivity(true);
    await settle();
    expect(requests.length).toBe(0);
    saved.resolve({ ...settings(), githubMirror: { enabled: false, url: "auto" } });
    await saving;
    await testing;
    expect(requests).toEqual([true]);
    expect(c.testChecks()).toEqual([check]);
  } finally {
    HttpNative.testConnectivity = original.probe;
    StoreNative.saveSettings = original.save;
  }
});

test("failed network saves roll back and prevent checking an older configuration", async () => {
  const original = { probe: HttpNative.testConnectivity, save: StoreNative.saveSettings };
  const saved = deferred<Settings>();
  let requests = 0;
  const store = createAppStore();
  store.settings.set(settings());
  StoreNative.saveSettings = async () => saved.promise;
  HttpNative.testConnectivity = async () => { requests++; return [check]; };
  try {
    const c = createSettingsController(store);
    const saving = c.setMirrorEnabled(true);
    const testing = c.testConnectivity();
    await settle();
    saved.reject(appError("IO", "save failed"));
    await saving;
    await testing;
    expect(c.mirrorEnabled()).toBe(false);
    expect(c.testBusy()).toBe(false);
    expect(c.testChecks()).toEqual([]);
    expect(requests).toBe(0);
    expect(store.notifications().length).toBe(1);
    expect(store.notifications()[0].tone).toBe("error");
    expect(store.notifications()[0].title).toBe(store.text("settings.saveFailed"));
    expect(store.notifications()[0].message).toBe(store.text("error.io"));
    await c.testConnectivity();
    expect(requests).toBe(1);
  } finally {
    HttpNative.testConnectivity = original.probe;
    StoreNative.saveSettings = original.save;
  }
});

test("an outdated save failure leaves newer settings and notifications unchanged", async () => {
  const original = StoreNative.saveSettings;
  const first = deferred<Settings>();
  let writes = 0;
  const store = createAppStore();
  store.settings.set(settings());
  StoreNative.saveSettings = async (value) => ++writes === 1 ? first.promise : value;
  try {
    const c = createSettingsController(store);
    const outdated = c.setMirrorEnabled(true);
    const latest = c.setMirrorEnabled(false);
    await settle();
    first.reject(appError("IO", "outdated save failed"));
    await outdated;
    await latest;
    expect(c.mirrorEnabled()).toBe(false);
    expect(store.settings()?.githubMirror.enabled).toBe(false);
    expect(store.notifications()).toEqual([]);
    expect(writes).toBe(2);
  } finally {
    StoreNative.saveSettings = original;
  }
});

test("custom proxy validation stays beside the field and valid drafts retain normalized saving", async () => {
  const original = StoreNative.saveSettings;
  const writes: Settings[] = [];
  const store = createAppStore();
  store.settings.set(settings());
  StoreNative.saveSettings = async (value) => { writes.push(value); return value; };
  try {
    const c = createSettingsController(store);
    c.setProxyMode("custom");
    expect(await c.saveCustomUrl()).toBe(false);
    expect(c.proxyUrlError()).toBe(store.text("settings.proxy.required"));
    c.editCustomUrl("invalid draft?");
    expect(c.proxyUrlError()).toBeNull();
    expect(await c.saveCustomUrl()).toBe(false);
    expect(c.proxyUrlError()).toBe(store.text("error.invalid_input"));
    expect(store.notifications()).toEqual([]);
    expect(writes).toEqual([]);
    c.editCustomUrl("socks5h://127.0.0.1");
    expect(c.proxyUrlError()).toBeNull();
    expect(await c.saveCustomUrl()).toBe(true);
    expect(writes[0].proxy).toEqual({ mode: "custom", customUrl: "socks5h://127.0.0.1:1080" });
    expect(store.notifications()).toEqual([]);
  } finally {
    StoreNative.saveSettings = original;
  }
});

test("edited network settings invalidate pending results and permit a fresh check", async () => {
  const original = { probe: HttpNative.testConnectivity, save: StoreNative.saveSettings };
  const first = deferred<ConnectivityCheck[]>();
  const second = deferred<ConnectivityCheck[]>();
  const requests: boolean[] = [];
  const store = createAppStore();
  store.settings.set(settings());
  StoreNative.saveSettings = async (value) => value;
  HttpNative.testConnectivity = async (all) => {
    requests.push(all);
    return requests.length === 1 ? first.promise : second.promise;
  };
  try {
    const c = createSettingsController(store);
    const stale = c.testConnectivity();
    await settle();
    await c.setMirrorUrl("auto");
    const current = c.testConnectivity(true);
    await settle();
    first.resolve([check]);
    await stale;
    expect(c.testChecks()).toEqual([]);
    expect(c.testBusy()).toBe(true);
    const mirrorCheck = { ...check, mirrorUrl: "https://gh-proxy.com" };
    second.resolve([mirrorCheck]);
    await current;
    expect(c.testChecks()).toEqual([mirrorCheck]);
    expect(c.testBusy()).toBe(false);
    c.editCustomUrl("socks5h://127.0.0.1:1080");
    expect(c.testChecks()).toEqual([]);
  } finally {
    first.resolve([]);
    second.resolve([]);
    HttpNative.testConnectivity = original.probe;
    StoreNative.saveSettings = original.save;
  }
});

test("custom proxy drafts are saved before testing and direct mode keeps the saved address", async () => {
  const original = { probe: HttpNative.testConnectivity, save: StoreNative.saveSettings };
  const writes: Settings[] = [];
  const proxies: string[] = [];
  const store = createAppStore();
  store.settings.set(settings());
  StoreNative.saveSettings = async (value) => { writes.push(value); return value; };
  HttpNative.testConnectivity = async () => {
    proxies.push(store.settings()?.proxy.customUrl ?? "");
    return [check];
  };
  try {
    const c = createSettingsController(store);
    c.setProxyMode("custom");
    c.editCustomUrl("socks5h://user:secret@127.0.0.1");
    await c.testConnectivity();
    expect(proxies).toEqual(["socks5h://user:secret@127.0.0.1:1080"]);
    c.editCustomUrl("invalid draft?");
    c.setProxyMode("none");
    await c.testConnectivity();
    expect(writes[writes.length - 1].proxy).toEqual({
      mode: "none", customUrl: "socks5h://user:secret@127.0.0.1:1080",
    });
    expect(proxies.length).toBe(2);
  } finally {
    HttpNative.testConnectivity = original.probe;
    StoreNative.saveSettings = original.save;
  }
});

test("a failed check cannot label a changed saved network with its old error", async () => {
  const original = HttpNative.testConnectivity;
  const response = deferred<ConnectivityCheck[]>();
  const store = createAppStore();
  store.settings.set(settings());
  HttpNative.testConnectivity = async () => response.promise;
  try {
    const c = createSettingsController(store);
    const testing = c.testConnectivity();
    await settle();
    store.settings.set({ ...settings(), proxy: { mode: "none", customUrl: null } });
    response.reject(appError("NETWORK", "old request failed"));
    await testing;
    expect(c.testError()).toBeNull();
    expect(c.testChecks()).toEqual([]);
  } finally {
    HttpNative.testConnectivity = original;
  }
});
