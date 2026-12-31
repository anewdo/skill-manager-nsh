import { expect, test } from "nsh/test";
import { FsNative, SourcesNative, TasksNative } from "skills-manager-nsh-native";
import { downloadTransientSource, extractZip, previewGithubSource } from "./api";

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
    cancel: TasksNative.cancel, preview: SourcesNative.preview };
  const registered: string[] = [];
  const cancelled: string[] = [];
  const released: string[] = [];
  let finish!: () => void;
  TasksNative.register = (id) => { registered.push(id); };
  TasksNative.cancel = (id) => { cancelled.push(id); };
  TasksNative.unregister = (id) => { released.push(id); };
  SourcesNative.preview = async (source) => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return { source, metadata: { name: "demo", description: "Preview" },
      relativeRoot: "nested/demo", revision: "rev", skillMd: "body" };
  };
  try {
    const abort = new AbortController();
    const source = { sourceType: "github", sourceKey: "github:owner/repo/demo" } as const;
    const request = previewGithubSource(source, abort.signal);
    abort.abort();
    expect(cancelled).toEqual(registered);
    finish();
    await request;
    expect(released).toEqual(registered);
    const lateAbort = new AbortController();
    const completed = previewGithubSource(source, lateAbort.signal);
    finish();
    await completed;
    lateAbort.abort();
    expect(cancelled.length).toBe(1);
    expect(released).toEqual(registered);
    let failure: unknown;
    try { await previewGithubSource(source, abort.signal); } catch (error) { failure = error; }
    expect((failure as { code: string }).code).toBe("CANCELLED");
    expect(registered.length).toBe(2);
  } finally {
    Object.assign(TasksNative, { register: original.register, unregister: original.unregister, cancel: original.cancel });
    SourcesNative.preview = original.preview;
  }
});
