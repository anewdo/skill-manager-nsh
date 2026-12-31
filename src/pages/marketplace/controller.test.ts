import { expect, test } from "nsh/test";
import { HttpNative, SourcesNative, TasksNative } from "skills-manager-nsh-native";
import { createAppStore } from "../../store";
import type { MarketplaceSkill } from "../../lib/types";
import { createMarketplaceController } from "./controller";

test("switching and closing a marketplace preview cancel native work and ignore late results", async () => {
  const original = { request: HttpNative.request, preview: SourcesNative.preview, cancel: TasksNative.cancel,
    dataDir: Object.getOwnPropertyDescriptor(process, "dataDir") };
  const cancelled: string[] = [];
  const tasks: { id: string; finish(): void }[] = [];
  let started!: () => void;
  const nextStart = () => new Promise<void>((resolve) => { started = resolve; });
  Object.defineProperty(process, "dataDir", { value: "D:/isolated", configurable: true });
  HttpNative.request = async () => '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"skills":[]}}}</script>';
  TasksNative.cancel = (id) => { cancelled.push(id); };
  SourcesNative.preview = async (source, id) => {
    await new Promise<void>((finish) => { tasks.push({ id, finish }); started(); });
    return { source, relativeRoot: ".", revision: "rev", metadata: { name: "demo", description: "Preview" },
      skillMd: "---\nname: demo\ndescription: Preview\n---\nbody\n" };
  };
  const entry = (name: string): MarketplaceSkill => {
    const [lineage] = SourcesNative.marketplaceSources([{ source: `preview/${name}`, skillId: "demo" }]);
    return { id: lineage.sourceKey, name, source: `preview/${name}`, skill_id: "demo", installs: 0, lineage };
  };
  try {
    const c = createMarketplaceController(createAppStore());
    const first = nextStart();
    c.openPreview(entry("one"));
    await first;
    const second = nextStart();
    c.openPreview(entry("two"));
    await second;
    expect(cancelled).toEqual([tasks[0].id]);
    tasks[0].finish();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(c.previewEntry()?.name).toBe("two");
    expect(c.preview()).toBeNull();
    c.closePreview();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toEqual(tasks.map((task) => task.id));
    tasks[1].finish();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(c.previewOpen()).toBe(false);
    expect(c.preview()).toBeNull();
    c.previewClosed();
  } finally {
    for (const task of tasks) task.finish();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    HttpNative.request = original.request;
    SourcesNative.preview = original.preview;
    TasksNative.cancel = original.cancel;
    if (original.dataDir !== undefined) Object.defineProperty(process, "dataDir", original.dataDir);
    else Reflect.deleteProperty(process, "dataDir");
  }
});
