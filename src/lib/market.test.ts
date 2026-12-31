import { expect, test } from "nsh/test";
import { FsNative, HttpNative, SourcesNative, TasksNative } from "skills-manager-nsh-native";
import { fetchLeaderboard, loadSkillPreview, parseLeaderboardHtml, parseSearchResponse, retainMarketInstall } from "./market";
import type { RepositorySnapshot } from "./types";

function snapshot(): RepositorySnapshot {
  return { reference: "refs/heads/main", revision: "rev", repository: "", candidates: [],
    dispose() {}, [Symbol.dispose]() {} } as RepositorySnapshot;
}

test("leaderboard requests share the canonical URL, cache results and refresh explicitly", async () => {
  const original = HttpNative.request;
  const requests: string[] = [];
  HttpNative.request = async (url) => {
    requests.push(url);
    return `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { skills: [{ source: "market/cache", skillId: `request-${requests.length}` }] } },
    })}</script>`;
  };
  try {
    const [first, shared] = await Promise.all([fetchLeaderboard(), fetchLeaderboard()]);
    expect(shared).toEqual(first);
    expect(await fetchLeaderboard()).toEqual(first);
    expect(requests).toEqual(["https://www.skills.sh/"]);
    const refreshed = await fetchLeaderboard(true);
    expect(refreshed[0].name).toBe("request-2");
    expect(await fetchLeaderboard()).toEqual(refreshed);
    expect(requests).toEqual(["https://www.skills.sh/", "https://www.skills.sh/"]);
  } finally {
    HttpNative.request = original;
  }
});

test("parses leaderboard and search responses and rejects malformed payloads", () => {
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        skills: [
          { source: "Owner/Repo", skillId: "demo", name: "Demo", installs: 120 },
          { source: "owner/repo", skillId: "demo", name: "Demo again", installs: 99 },
          { source: "example.com", skill_id: "site", installs: 7 },
        ],
      },
    },
  })}</script>`;
  const skills = parseLeaderboardHtml(html);
  expect(skills.length).toBe(2);
  expect(skills[0].id).toBe("github:owner/repo/demo");
  expect(skills[0].source).toBe("owner/repo");
  expect(skills[0].name).toBe("Demo");
  expect(skills[0].installs).toBe(120);
  expect(skills[0].lineage.sourceKey).toBe("github:owner/repo/demo");
  expect(skills[1].id).toBe("well_known:example.com/site");
  expect(skills[1].name).toBe("site");

  const embedded =
    '<script>self.__next_f.push([1,"{\\"source\\":\\"owner/repo\\",\\"skillId\\":\\"one\\",\\"name\\":\\"One\\",\\"installs\\":42}"])</script>';
  const embeddedSkills = parseLeaderboardHtml(embedded);
  expect(embeddedSkills.length).toBe(1);
  expect(embeddedSkills[0].id).toBe("github:owner/repo/one");
  expect(embeddedSkills[0].installs).toBe(42);

  const legacy = '{"source":"example.com","skill_id":"two","name":"Two","installs":5}';
  const legacySkills = parseLeaderboardHtml(legacy);
  expect(legacySkills.length).toBe(1);
  expect(legacySkills[0].id).toBe("well_known:example.com/two");
  expect(legacySkills[0].installs).toBe(5);

  expect(() => parseLeaderboardHtml("<html></html>")).toThrow();

  const direct = parseSearchResponse(
    JSON.stringify([{ source: "owner/repo", skillId: "demo", name: "Demo", installs: 3 }]),
  );
  expect(direct.length).toBe(1);
  expect(direct[0].name).toBe("Demo");

  const wrapped = parseSearchResponse(
    JSON.stringify({ skills: [{ source: "example.com", id: "demo", installs: 1 }] }),
  );
  expect(wrapped[0].id).toBe("well_known:example.com/demo");
  expect(wrapped[0].name).toBe("demo");

  expect(() => parseSearchResponse("not json")).toThrow();
  expect(() => parseSearchResponse(JSON.stringify({}))).toThrow();
  expect(() => parseSearchResponse(JSON.stringify([{ skillId: "demo" }]))).toThrow();
  expect(() => parseSearchResponse(JSON.stringify([
    { source: "owner/repo/extra", skillId: "demo" },
  ]))).toThrow();
});

test("GitHub previews read only a document and cache the resolved nested source", async () => {
  const original = { previewSnapshot: SourcesNative.previewSnapshot, download: SourcesNative.download,
    fetchSnapshot: SourcesNative.fetchSnapshot };
  let reads = 0;
  const [source] = SourcesNative.marketplaceSources([{ source: "preview/cache", skillId: "demo" }]);
  const resolved = { ...source, subpath: "skills/nested/demo", sourceKey: "github:preview/cache/skills/nested/demo" };
  SourcesNative.fetchSnapshot = async () => snapshot();
  SourcesNative.previewSnapshot = async () => {
    reads += 1;
    return { source: resolved, metadata: { name: "demo", description: "Preview" },
      relativeRoot: "skills/nested/demo", revision: "rev", reference: "refs/heads/main",
      skillMd: "---\nname: demo\ndescription: Preview\n---\n# Body\n" };
  };
  SourcesNative.download = async () => { throw new Error("unexpected full Skill download"); };
  try {
    const context = { skills: [], dataDir: "D:/isolated" };
    const preview = await loadSkillPreview(source, context);
    expect(preview.source).toEqual(resolved);
    expect(preview.relative_root).toBe("skills/nested/demo");
    expect(preview.name).toBe("demo");
    expect(preview.skill_md.includes("# Body")).toBe(true);
    expect(await loadSkillPreview(source, context)).toEqual(preview);
    expect(reads).toBe(1);
  } finally {
    Object.assign(SourcesNative, original);
  }
});

test("cancelled GitHub previews cannot populate the cache after a late native completion", async () => {
  const original = { preview: SourcesNative.previewSnapshot, cancel: TasksNative.cancel,
    fetch: SourcesNative.fetchSnapshot };
  const [source] = SourcesNative.marketplaceSources([{ source: "preview/cancel", skillId: "demo" }]);
  let finish!: () => void;
  let started!: () => void;
  let reads = 0;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  TasksNative.cancel = () => {};
  SourcesNative.fetchSnapshot = async () => snapshot();
  SourcesNative.previewSnapshot = async () => {
    reads += 1;
    if (reads === 1) {
      started();
      await new Promise<void>((resolve) => { finish = resolve; });
    }
    return { source, metadata: { name: "demo", description: "Preview" }, relativeRoot: ".", revision: "rev", reference: "refs/heads/main",
      skillMd: "---\nname: demo\ndescription: Preview\n---\nbody\n" };
  };
  try {
    const abort = new AbortController();
    const context = { skills: [], dataDir: "D:/isolated" };
    const request = loadSkillPreview(source, { ...context, signal: abort.signal });
    await ready;
    abort.abort();
    finish();
    let failure: unknown;
    try { await request; } catch (error) { failure = error; }
    expect((failure as { code: string }).code).toBe("CANCELLED");
    await loadSkillPreview(source, context);
    expect(reads).toBe(2);
  } finally {
    SourcesNative.previewSnapshot = original.preview;
    SourcesNative.fetchSnapshot = original.fetch;
    TasksNative.cancel = original.cancel;
  }
});

test("well-known previews dispose a download that completes after cancellation", async () => {
  const original = { download: SourcesNative.download, read: FsNative.readLimitedTextFile,
    cancel: TasksNative.cancel };
  const [source] = SourcesNative.marketplaceSources([{ source: "preview-cancel.example", skillId: "demo" }]);
  let finish!: () => void;
  let started!: () => void;
  let disposed = 0;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  TasksNative.cancel = () => {};
  SourcesNative.download = async () => {
    started();
    await new Promise<void>((resolve) => { finish = resolve; });
    return { root: "D:/isolated/download", source, relativeRoot: ".", revision: null, digest: null,
      dispose: () => { disposed += 1; }, [Symbol.dispose]: () => {} };
  };
  FsNative.readLimitedTextFile = async () => { throw new Error("unexpected cancelled document read"); };
  try {
    const abort = new AbortController();
    const request = loadSkillPreview(source, { skills: [], dataDir: "D:/isolated", signal: abort.signal });
    await ready;
    abort.abort();
    finish();
    let failure: unknown;
    try { await request; } catch (error) { failure = error; }
    expect((failure as { code: string }).code).toBe("CANCELLED");
    expect(disposed).toBe(1);
  } finally {
    SourcesNative.download = original.download;
    FsNative.readLimitedTextFile = original.read;
    TasksNative.cancel = original.cancel;
  }
});

test("builds canonical marketplace sources", () => {
  const [github, website] = SourcesNative.marketplaceSources([
    { source: "Owner/Repo.git", skillId: "nested/skill" },
    { source: "WWW.Example.COM", skillId: "ui" },
  ]);
  expect(github.sourceKey).toBe("github:owner/repo/nested/skill");
  expect(github.repository).toBe("owner/repo");
  expect(github.url).toBe("https://github.com/owner/repo.git");

  expect(github.marketplaceSkillId).toBe("nested/skill");
  expect(github.subpath).toBeUndefined();
  expect(github.gitRef).toBeUndefined();
  expect(website.sourceType).toBe("well_known");
  expect(website.sourceKey).toBe("well_known:www.example.com/ui");
  expect(website.url).toBe("https://skills.sh/site/www.example.com/ui");

});

test("displayed previews retain their version beyond text and snapshot expiry while local previews use the current revision", async () => {
  const original = { fetch: SourcesNative.fetchSnapshot, preview: SourcesNative.previewSnapshot, now: Date.now };
  let clock = original.now();
  let latest = "older-commit";
  const fetched: { reference: string | null; revision: string | null }[] = [];
  Date.now = () => clock;
  SourcesNative.fetchSnapshot = async (_source, reference, revision) => {
    fetched.push({ reference, revision });
    return { reference: reference ?? "refs/heads/main", revision: revision ?? latest, dispose() {} } as RepositorySnapshot;
  };
  SourcesNative.previewSnapshot = async (snapshot, source) => ({ source,
    metadata: { name: "demo", description: "Preview" }, relativeRoot: "skills/demo",
    reference: snapshot.reference, revision: snapshot.revision, skillMd: "body" });
  const [source] = SourcesNative.marketplaceSources([{ source: "preview/long-open", skillId: "demo" }]);
  const task = { id: "isolated-preview-install", onEvent() {}, isCancelRequested: () => false };
  try {
    const displayed = await loadSkillPreview(source, { skills: [], dataDir: "D:/isolated" });
    clock += 6 * 60 * 1000;
    latest = "newer-commit";
    const queued = retainMarketInstall(source, displayed);
    expect(await queued.lease!.run(task, async (snapshot) => snapshot.revision)).toBe("older-commit");
    queued.lease!.release();
    expect(fetched[1]).toEqual({ reference: "refs/heads/main", revision: "older-commit" });
    const fresh = retainMarketInstall(source);
    expect(await fresh.lease!.run(task, async (snapshot) => snapshot.revision)).toBe("newer-commit");
    fresh.lease!.release();
    const local = retainMarketInstall(source, { ...displayed, reference: undefined, revision: "local-commit" });
    expect(await local.lease!.run(task, async (snapshot) => snapshot.revision)).toBe("newer-commit");
    local.lease!.release();
    const [website] = SourcesNative.marketplaceSources([{ source: "keep-source.example", skillId: "demo" }]);
    const remote = retainMarketInstall(website, { ...displayed, source: { ...website, digest: "cached-digest" } });
    expect(remote.source).toEqual(website);
    expect(remote.lease).toBeNull();
  } finally {
    SourcesNative.fetchSnapshot = original.fetch;
    SourcesNative.previewSnapshot = original.preview;
    Date.now = original.now;
  }
});
