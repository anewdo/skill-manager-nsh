import { expect, test } from "nsh/test";
import { HttpNative, SourcesNative, TasksNative } from "skills-manager-nsh-native";
import { createAppStore } from "../../store";
import type { MarketplaceSkill, RepositorySnapshot } from "../../lib/types";
import { createMarketplaceController } from "./controller";

test("source filters count the full result and reset when mixed sources disappear", async () => {
  const original = HttpNative.request;
  const requests: string[] = [];
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  HttpNative.request = async (url) => {
    requests.push(url);
    const term = new URL(url).searchParams.get("q");
    const github = { source: "market/controller", skillId: "github" };
    const website = { source: "market-controller.example", skillId: "website" };
    const skills = term === "controller-market-search" ? [github, { ...github, skillId: "second" }, website]
      : term === "controller-market-web" ? [website]
      : term === "controller-market-empty" ? [] : [github];
    return url.includes("/api/search") ? JSON.stringify({ skills })
      : `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { skills } } })}</script>`;
  };
  try {
    const c = createMarketplaceController(createAppStore());
    await settle();
    c.refresh();
    await settle();
    expect(c.showSourceFilter()).toBe(false);
    expect(c.sourceCounts()).toEqual({ all: 1, github: 1, well_known: 0 });
    c.editQuery("controller-market-search");
    c.submitQuery();
    await settle();
    expect(c.searching()).toBe(true);
    expect(c.showSourceFilter()).toBe(true);
    expect(c.sourceFilter()).toBe("all");
    const beforeFilter = requests.length;
    for (const [filter, count] of [["github", 2], ["well_known", 1], ["all", 3]] as const) {
      c.sourceFilter.set(filter);
      expect(c.filtered().length).toBe(count);
      expect(c.showSourceFilter()).toBe(true);
      expect(c.sourceCounts()).toEqual({ all: 3, github: 2, well_known: 1 });
    }
    expect(requests.length).toBe(beforeFilter);
    c.sourceFilter.set("well_known");
    const beforeRefresh = requests.length;
    c.refresh();
    await settle();
    expect(requests.length).toBe(beforeRefresh + 1);
    expect(requests[requests.length - 1]).toBe("https://www.skills.sh/api/search?q=controller-market-search&limit=60");
    expect(c.sourceFilter()).toBe("well_known");
    const beforeClear = requests.length;
    c.editQuery("");
    await settle();
    expect(c.searching()).toBe(false);
    expect(c.showSourceFilter()).toBe(false);
    expect(c.sourceFilter()).toBe("all");
    expect(c.filtered().length).toBe(1);
    expect(requests.length).toBe(beforeClear);

    for (const [term, count] of [["controller-market-web", 1], ["controller-market-empty", 0]] as const) {
      c.editQuery("controller-market-search");
      c.submitQuery();
      await settle();
      c.sourceFilter.set("github");
      c.editQuery(term);
      c.submitQuery();
      await settle();
      expect(c.showSourceFilter()).toBe(false);
      expect(c.sourceFilter()).toBe("all");
      expect(c.filtered().length).toBe(count);
    }
  } finally {
    HttpNative.request = original;
  }
});

test("author filters stay local, restore after search, and fall back when refreshed rankings lose an author", async () => {
  const original = HttpNative.request;
  const requests: string[] = [];
  let removed = false;
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  HttpNative.request = async (url) => {
    requests.push(url);
    const skills = url.includes("/api/search")
      ? [{ source: "author-filter.example", skillId: "website" }, { source: "author-filter/skills", skillId: "github" }]
      : removed ? [{ source: "anthropics/skills", skillId: "other" }]
      : [{ source: "vercel-labs/skills", skillId: "first" }, { source: "anthropics/skills", skillId: "other" },
        { source: "vercel-labs/agent-skills", skillId: "second" }];
    return url.includes("/api/search") ? JSON.stringify({ skills })
      : `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { skills } } })}</script>`;
  };
  try {
    const store = createAppStore();
    const c = createMarketplaceController(store);
    await settle();
    c.refresh();
    await settle();
    expect(c.authors().map((author) => author.owner)).toEqual(["vercel-labs", "anthropics"]);
    expect(c.authorFilter()).toBe("all");
    const beforeFilter = requests.length;
    c.selectAuthor("vercel-labs");
    expect(c.filtered().map((item) => item.name)).toEqual(["first", "second"]);
    expect(requests.length).toBe(beforeFilter);
    store.settings.set({
      language: "zh_cn", theme: "system", proxy: { mode: "system", customUrl: null },
      githubMirror: { enabled: false, url: "https://gh-proxy.com" }, showMarketAvatars: false,
      hiddenAgents: [], agentOrder: [], deployMode: "link", autoCheckUpdates: true,
      updateCheckIntervalHours: 3, projectHistory: [],
    });
    expect(c.showAvatars()).toBe(false);
    expect(c.avatarOwner(c.filtered()[0])).toBeNull();
    store.settings.set({ ...store.settings()!, showMarketAvatars: true });
    expect(c.showAvatars()).toBe(true);

    c.editQuery("controller-author-search");
    c.submitQuery();
    await settle();
    expect(c.authors()).toEqual([]);
    expect(c.showSourceFilter()).toBe(true);
    expect(c.filtered().length).toBe(2);
    c.sourceFilter.set("well_known");
    expect(c.filtered()[0].source).toBe("author-filter.example");
    c.editQuery("");
    await settle();
    expect(c.authorFilter()).toBe("vercel-labs");
    expect(c.sourceFilter()).toBe("all");
    expect(c.filtered().map((item) => item.name)).toEqual(["first", "second"]);
    const beforeRefresh = requests.length;
    c.refresh();
    await settle();
    expect(c.authorFilter()).toBe("vercel-labs");
    expect(requests.length).toBe(beforeRefresh + 1);
    removed = true;
    c.refresh();
    await settle();
    expect(c.authorFilter()).toBe("all");
    expect(c.authors().map((author) => author.owner)).toEqual(["anthropics"]);
    expect(c.filtered()[0].name).toBe("other");
  } finally {
    HttpNative.request = original;
  }
});

test("switching and closing a marketplace preview cancel native work and ignore late results", async () => {
  const original = { request: HttpNative.request, preview: SourcesNative.previewSnapshot,
    snapshot: SourcesNative.fetchSnapshot, cancel: TasksNative.cancel,
    dataDir: Object.getOwnPropertyDescriptor(process, "dataDir") };
  const cancelled: string[] = [];
  const tasks: { id: string; finish(): void }[] = [];
  let started!: () => void;
  const nextStart = () => new Promise<void>((resolve) => { started = resolve; });
  Object.defineProperty(process, "dataDir", { value: "D:/isolated", configurable: true });
  HttpNative.request = async () => '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"skills":[]}}}</script>';
  TasksNative.cancel = (id) => { cancelled.push(id); };
  SourcesNative.fetchSnapshot = async () => ({ reference: "refs/heads/main", revision: "rev", dispose() {} }) as RepositorySnapshot;
  SourcesNative.previewSnapshot = async (_snapshot, source, id) => {
    await new Promise<void>((finish) => { tasks.push({ id, finish }); started(); });
    return { source, relativeRoot: ".", revision: "rev", reference: "refs/heads/main", metadata: { name: "demo", description: "Preview" },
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
    SourcesNative.previewSnapshot = original.preview;
    SourcesNative.fetchSnapshot = original.snapshot;
    TasksNative.cancel = original.cancel;
    if (original.dataDir !== undefined) Object.defineProperty(process, "dataDir", original.dataDir);
    else Reflect.deleteProperty(process, "dataDir");
  }
});
