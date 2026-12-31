import { expect, test } from "nsh/test";
import { FsNative, SourcesNative, TasksNative } from "skills-manager-nsh-native";
import { downloadTransientSource, extractZip, withTemporaryTask } from "./api";

test("temporary extraction and preview tasks release tokens without replacing their result", async () => {
  const original = { register: TasksNative.register, unregister: TasksNative.unregister,
    extract: FsNative.extractZip, download: SourcesNative.download };
  const registered: string[] = [];
  const released: string[] = [];
  const failure = new Error("download failed");
  TasksNative.register = (id) => { registered.push(id); };
  TasksNative.unregister = (id) => { released.push(id); };
  FsNative.extractZip = async () => null;
  SourcesNative.download = async () => { throw failure; };
  try {
    expect(await extractZip("D:/isolated/skill.zip", "unchanged")).toBeNull();
    let rejected: unknown;
    try {
      await downloadTransientSource({ sourceType: "github", sourceKey: "github:owner/repo/demo" });
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBe(failure);
    expect(registered[0].startsWith("extract-zip-")).toBe(true);
    expect(registered[1].startsWith("download-")).toBe(true);
    expect(released).toEqual(registered);
  } finally {
    TasksNative.register = original.register;
    TasksNative.unregister = original.unregister;
    FsNative.extractZip = original.extract;
    SourcesNative.download = original.download;
  }
});

test("temporary preview cancellation reaches native tasks and releases the listener and token", async () => {
  const original = { register: TasksNative.register, unregister: TasksNative.unregister,
    cancel: TasksNative.cancel };
  const registered: string[] = [];
  const cancelled: string[] = [];
  const released: string[] = [];
  let finish!: () => void;
  TasksNative.register = (id) => { registered.push(id); };
  TasksNative.cancel = (id) => { cancelled.push(id); };
  TasksNative.unregister = (id) => { released.push(id); };
  const preview = (signal: AbortSignal) => withTemporaryTask("preview", async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return "body";
  }, signal);
  try {
    const abort = new AbortController();
    const request = preview(abort.signal);
    abort.abort();
    expect(cancelled).toEqual(registered);
    finish();
    await request;
    expect(released).toEqual(registered);
    const lateAbort = new AbortController();
    const completed = preview(lateAbort.signal);
    finish();
    await completed;
    lateAbort.abort();
    expect(cancelled.length).toBe(1);
    expect(released).toEqual(registered);
    let failure: unknown;
    try { await preview(abort.signal); } catch (error) { failure = error; }
    expect((failure as { code: string }).code).toBe("CANCELLED");
    expect(registered.length).toBe(2);
  } finally {
    Object.assign(TasksNative, { register: original.register, unregister: original.unregister, cancel: original.cancel });
  }
});
