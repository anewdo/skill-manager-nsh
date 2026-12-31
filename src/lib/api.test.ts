import { expect, test } from "nsh/test";
import { FsNative, SourcesNative, TasksNative } from "skills-manager-nsh-native";
import { downloadTransientSource, extractZip } from "./api";

test("temporary extraction and preview tasks release tokens without replacing their result", async () => {
  const original = { register: TasksNative.register, unregister: TasksNative.unregister,
    extract: FsNative.extractZip, download: SourcesNative.download };
  const registered: string[] = [];
  const released: string[] = [];
  const failure = new Error("download failed");
  TasksNative.register = (id) => { registered.push(id); };
  TasksNative.unregister = (id) => { released.push(id); throw new Error("unregister failed"); };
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
