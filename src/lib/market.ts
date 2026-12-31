import { join } from "path";
import { HttpNative, parseSkillManifest, SourcesNative } from "skills-manager-nsh-native";
import * as api from "./api";
import { appError } from "./errors";
import { marketSnapshots } from "./market-snapshots";
import { readSkillDocument, requireLibraryDirectory } from "./skill-file";
import { findInstalledSource, installedSourceIndex, sourceIdentityKeys } from "./source";
import type {
  InstalledSkill,
  MarketplaceSkill,
  SkillPreview,
  SkillSource,
} from "./types";

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const MARKET_CACHE_TTL_MS = 5 * 60 * 1000;
const PREVIEW_CACHE_TTL_MS = 3 * 60 * 1000;
const MAX_PREVIEW_ENTRIES = 5;
const NEXT_DATA_MARKER = '<script id="__NEXT_DATA__" type="application/json">';

const EMBEDDED_SKILL_PATTERN =
  /(?:\\)?"source(?:\\)?":(?:\\)?"([^"\\]+)(?:\\)?",(?:[^{}]|\\.)*?(?:(?:\\)?"skillId(?:\\)?"|(?:\\)?"skill_id(?:\\)?"):(?:\\)?"([^"\\]+)(?:\\)?",(?:[^{}]|\\.)*?(?:\\)?"name(?:\\)?":(?:\\)?"([^"\\]*)(?:\\)?",(?:[^{}]|\\.)*?(?:\\)?"installs(?:\\)?":(\d+)/g;

const LEGACY_SKILL_PATTERN =
  /\{"source":"([^"]+)","skill_id":"([^"]+)"(?:,"name":"([^"]*)")?(?:.*?"installs":(\d+))?\}/g;

interface CachedMarketList {
  storedAt: number;
  skills: MarketplaceSkill[];
}

type MarketEntry = Omit<MarketplaceSkill, "id" | "lineage">;

interface CachedPreview {
  preview: SkillPreview;
  storedAt: number;
  lastAccessed: number;
}

const marketCache = new Map<string, CachedMarketList>();
const previewCache = new Map<string, CachedPreview>();
const inflight = new Map<string, Promise<MarketplaceSkill[]>>();

/** Fetches a skills.sh leaderboard, reusing a fresh cached list unless forced. */
export async function fetchLeaderboard(
  forceRefresh = false,
): Promise<MarketplaceSkill[]> {
  return loadCached("leaderboard", forceRefresh, async () => {
    const body = await HttpNative.request(
      "https://www.skills.sh/",
      REQUEST_TIMEOUT_MS,
      MAX_RESPONSE_BYTES,
    );
    return parseLeaderboardHtml(body);
  });
}

/** Searches skills.sh, reusing a fresh cached result unless forced. */
export async function searchMarket(
  query: string,
  limit = 60,
  forceRefresh = false,
): Promise<MarketplaceSkill[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw appError("INVALID_INPUT", "search query is required");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 300) {
    throw appError("INVALID_INPUT", "search limit must be between 1 and 300");
  }
  const key = `search:${trimmed.toLowerCase()}:${limit}`;
  return loadCached(key, forceRefresh, async () => {
    const url = new URL("https://www.skills.sh/api/search");
    url.searchParams.set("q", trimmed);
    url.searchParams.set("limit", String(limit));
    const body = await HttpNative.request(url.toString(), REQUEST_TIMEOUT_MS, MAX_RESPONSE_BYTES);
    return parseSearchResponse(body);
  });
}

/** Loads a preview, preferring an installed copy and caching remote downloads briefly. */
export async function loadSkillPreview(
  source: SkillSource,
  context: { skills: InstalledSkill[]; dataDir: string; signal?: AbortSignal },
): Promise<SkillPreview> {
  api.checkPreviewCancelled(context.signal);
  const key = sourceIdentityKeys(source)[0];
  const index = installedSourceIndex(context.skills);
  const cached = previewGet(key);
  const local = await localPreview(cached?.source ?? source, context.dataDir, index);
  api.checkPreviewCancelled(context.signal);
  if (local !== null) {
    return local;
  }
  if (cached !== null) {
    return cached;
  }
  if (source.sourceType === "github") {
    const document = await api.withTemporaryTask("preview", async (id) => {
      const lease = marketSnapshots.retain(source);
      try {
        return await lease.run({ id, signal: context.signal, onEvent: () => {},
          isCancelRequested: () => context.signal?.aborted ?? false },
        (snapshot) => SourcesNative.previewSnapshot(snapshot, source, id, () => {}));
      } finally {
        lease.release();
      }
    }, context.signal);
    api.checkPreviewCancelled(context.signal);
    const local = await localPreview(document.source, context.dataDir, index);
    api.checkPreviewCancelled(context.signal);
    if (local !== null) return local;
    const preview: SkillPreview = {
      source: document.source, relative_root: document.relativeRoot,
      name: document.metadata.name, description: document.metadata.description,
      skill_md: document.skillMd, revision: document.revision, reference: document.reference, digest: null,
    };
    previewInsert(key, preview);
    return preview;
  }
  const handle = await api.downloadTransientSource(source, context.signal);
  try {
    api.checkPreviewCancelled(context.signal);
    const local = await localPreview(handle.source!, context.dataDir, index);
    api.checkPreviewCancelled(context.signal);
    if (local !== null) {
      return local;
    }
    const skillMd = await readSkillDocument(handle.root);
    api.checkPreviewCancelled(context.signal);
    const manifest = parseSkillManifest(skillMd, join(handle.root, "SKILL.md"));
    const preview: SkillPreview = {
      source: { ...handle.source!, digest: handle.digest ?? undefined },
      relative_root: handle.relativeRoot,
      name: manifest.name,
      description: manifest.description,
      skill_md: skillMd,
      revision: handle.revision,
      digest: handle.digest,
    };
    previewInsert(key, preview);
    return preview;
  } finally {
    handle.dispose();
  }
}

/** 在安装入队时锁定已展示或仍有效的预览版本。 */
export function retainMarketInstall(source: SkillSource, displayed?: SkillPreview) {
  if (source.sourceType !== "github") return { source, lease: null };
  const preview = displayed ?? previewGet(sourceIdentityKeys(source)[0]);
  const installSource = preview?.source ?? source;
  return {
    source: installSource,
    lease: marketSnapshots.retain(installSource, preview?.reference != null ? preview : undefined),
  };
}

/** Parses a skills.sh leaderboard HTML document. */
export function parseLeaderboardHtml(html: string): MarketplaceSkill[] {
  const fromNextData = parseNextData(html);
  if (fromNextData !== null) {
    return fromNextData;
  }
  const embedded = parseEmbeddedWithRegex(html, EMBEDDED_SKILL_PATTERN);
  if (embedded.length > 0) {
    return embedded;
  }
  const legacy = parseEmbeddedWithRegex(html, LEGACY_SKILL_PATTERN);
  if (legacy.length > 0) {
    return legacy;
  }
  throw invalidResponse("skills.sh leaderboard does not contain a recognized skill list");
}

/** Parses a skills.sh search API response. */
export function parseSearchResponse(body: string): MarketplaceSkill[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch (error) {
    throw invalidResponse(`invalid skills.sh search response: ${errorMessage(error)}`);
  }
  let skills: unknown;
  if (Array.isArray(payload)) {
    skills = payload;
  } else if (
    typeof payload === "object" &&
    payload !== null &&
    Array.isArray((payload as Record<string, unknown>).skills)
  ) {
    skills = (payload as Record<string, unknown>).skills;
  } else {
    throw invalidResponse("skills.sh search response is missing skills");
  }
  return parseSkillsArray(skills as unknown[]);
}

async function loadCached(
  key: string,
  forceRefresh: boolean,
  fetch: () => Promise<MarketplaceSkill[]>,
): Promise<MarketplaceSkill[]> {
  if (!forceRefresh) {
    const fresh = freshMarketList(key);
    if (fresh !== null) {
      return fresh;
    }
  }
  const existing = inflight.get(key);
  if (!forceRefresh && existing !== undefined) {
    return existing;
  }
  const previous = forceRefresh && existing !== undefined ? existing.catch(() => []) : Promise.resolve<MarketplaceSkill[]>([]);
  const request = previous
    .then(() => fetch())
    .then((skills) => {
      const now = Date.now();
      for (const [cachedKey, cached] of marketCache) {
        if (now - cached.storedAt >= MARKET_CACHE_TTL_MS) {
          marketCache.delete(cachedKey);
        }
      }
      marketCache.set(key, { storedAt: now, skills });
      return skills;
    })
    .finally(() => {
      if (inflight.get(key) === request) {
        inflight.delete(key);
      }
    });
  inflight.set(key, request);
  return request;
}

function freshMarketList(key: string): MarketplaceSkill[] | null {
  const cached = marketCache.get(key);
  if (cached === undefined) {
    return null;
  }
  if (Date.now() - cached.storedAt >= MARKET_CACHE_TTL_MS) {
    return null;
  }
  return cached.skills;
}

function previewGet(key: string): SkillPreview | null {
  purgeExpiredPreviews();
  const cached = previewCache.get(key);
  if (cached === undefined) {
    return null;
  }
  cached.lastAccessed = Date.now();
  return cached.preview;
}

function previewInsert(key: string, preview: SkillPreview): void {
  purgeExpiredPreviews();
  const now = Date.now();
  previewCache.set(key, { preview, storedAt: now, lastAccessed: now });
  while (previewCache.size > MAX_PREVIEW_ENTRIES) {
    let oldestKey: string | null = null;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (const [candidateKey, entry] of previewCache) {
      if (entry.lastAccessed < oldestAccess) {
        oldestAccess = entry.lastAccessed;
        oldestKey = candidateKey;
      }
    }
    if (oldestKey === null) {
      break;
    }
    previewCache.delete(oldestKey);
  }
}

function purgeExpiredPreviews(): void {
  const now = Date.now();
  for (const [key, entry] of previewCache) {
    if (now - entry.storedAt >= PREVIEW_CACHE_TTL_MS) {
      previewCache.delete(key);
    }
  }
}

async function localPreview(
  source: SkillSource,
  dataDir: string,
  index: ReadonlyMap<string, InstalledSkill>,
): Promise<SkillPreview | null> {
  const skill = findInstalledSource(index, source);
  if (skill === null) {
    return null;
  }
  const root = joinLibrarySkill(dataDir, skill.rootRelpath);
  await requireLibraryDirectory(root, skill.id);
  const skillMd = await readSkillDocument(root);
  const manifest = parseSkillManifest(skillMd, join(root, "SKILL.md"));
  return {
    source: skill.source ?? source,
    relative_root: skill.rootRelpath,
    name: manifest.name,
    description: manifest.description,
    skill_md: skillMd,
    revision: skill.installedRevision,
    digest: skill.source?.digest ?? null,
  };
}

function joinLibrarySkill(dataDir: string, rootRelpath: string): string {
  const segments = rootRelpath.split("/");
  if (
    rootRelpath.length === 0 ||
    segments.some(
      (segment) =>
        segment.length === 0 || segment === "." || segment === ".." || segment.includes("\\"),
    )
  ) {
    throw appError("UNSAFE_PATH", "Skill path escapes the library root");
  }
  return join(dataDir, "skills", ...segments);
}

function parseNextData(html: string): MarketplaceSkill[] | null {
  const marker = html.indexOf(NEXT_DATA_MARKER);
  if (marker === -1) {
    return null;
  }
  const start = marker + NEXT_DATA_MARKER.length;
  const end = html.indexOf("</script>", start);
  if (end === -1) {
    throw invalidResponse("skills.sh __NEXT_DATA__ script is not closed");
  }
  let data: unknown;
  try {
    data = JSON.parse(html.slice(start, end));
  } catch (error) {
    throw invalidResponse(`invalid skills.sh __NEXT_DATA__: ${errorMessage(error)}`);
  }
  const pageProps =
    typeof data === "object" && data !== null
      ? ((data as Record<string, unknown>).props as Record<string, unknown> | undefined)?.pageProps
      : undefined;
  if (typeof pageProps !== "object" || pageProps === null) {
    return null;
  }
  const fields = pageProps as Record<string, unknown>;
  let raw: unknown;
  if (Object.prototype.hasOwnProperty.call(fields, "initialSkills")) {
    raw = fields.initialSkills;
  } else if (Object.prototype.hasOwnProperty.call(fields, "skills")) {
    raw = fields.skills;
  } else if (Object.prototype.hasOwnProperty.call(fields, "items")) {
    raw = fields.items;
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  return parseSkillsArray(raw);
}

function parseEmbeddedWithRegex(html: string, pattern: RegExp): MarketplaceSkill[] {
  const entries: MarketEntry[] = [];
  for (const match of html.matchAll(pattern)) {
    const source = unescapeQuotes(match[1] ?? "");
    const skillId = unescapeQuotes(match[2] ?? "");
    const rawName = match[3] === undefined ? undefined : unescapeQuotes(match[3]);
    const name =
      rawName !== undefined && rawName.trim().length > 0 ? rawName.trim() : skillId;
    const installs = match[4] === undefined ? 0 : Number.parseInt(match[4], 10);
    entries.push({
      source,
      skill_id: skillId,
      name,
      installs: Number.isSafeInteger(installs) ? installs : 0,
    });
  }
  return marketplaceSkills(entries);
}

function parseSkillsArray(items: unknown[]): MarketplaceSkill[] {
  const entries: MarketEntry[] = [];
  for (const item of items) {
    const record: Record<string, unknown> =
      typeof item === "object" && item !== null && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : {};
    const source = requiredString(record, "source");
    const skillId = requiredSkillId(record);
    const name = parseName(record, skillId);
    const installs = parseInstalls(record);
    entries.push({ source, skill_id: skillId, name, installs });
  }
  return marketplaceSkills(entries);
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidResponse(`skills.sh entry is missing ${key}`);
  }
  return value.trim();
}

function requiredSkillId(record: Record<string, unknown>): string {
  let found = false;
  let raw: unknown;
  for (const key of ["skillId", "skill_id", "id"]) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      found = true;
      raw = record[key];
      break;
    }
  }
  if (!found || typeof raw !== "string" || raw.trim().length === 0) {
    throw invalidResponse("skills.sh entry is missing skillId");
  }
  return raw;
}

function parseName(record: Record<string, unknown>, skillId: string): string {
  if (!Object.prototype.hasOwnProperty.call(record, "name") || record.name === null) {
    return skillId;
  }
  if (typeof record.name !== "string") {
    throw invalidResponse("skills.sh entry has an invalid name");
  }
  const trimmed = record.name.trim();
  return trimmed.length === 0 ? skillId : trimmed;
}

function parseInstalls(record: Record<string, unknown>): number {
  if (!Object.prototype.hasOwnProperty.call(record, "installs") || record.installs === null) {
    return 0;
  }
  const value = record.installs;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalidResponse("skills.sh entry has invalid installs");
  }
  return value;
}

function marketplaceSkills(entries: MarketEntry[]): MarketplaceSkill[] {
  let sources: SkillSource[];
  try {
    sources = SourcesNative.marketplaceSources(
      entries.map((entry) => ({ source: entry.source, skillId: entry.skill_id })),
    );
  } catch (error) {
    throw invalidResponse(`skills.sh entry has an invalid source: ${errorMessage(error)}`);
  }
  const seen = new Set<string>();
  const skills: MarketplaceSkill[] = [];
  for (let index = 0; index < entries.length; index++) {
    const lineage = sources[index];
    if (seen.has(lineage.sourceKey)) continue;
    seen.add(lineage.sourceKey);
    const entry = entries[index];
    skills.push({
      ...entry,
      id: lineage.sourceKey,
      skill_id: entry.skill_id.trim(),
      source: lineage.repository ?? entry.source.trim().toLowerCase(),
      lineage,
    });
  }
  return skills;
}

function unescapeQuotes(value: string): string {
  return value.replace(/\\"/g, '"');
}

function invalidResponse(message: string) {
  return appError("NETWORK", message);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null) {
    const fields = error as Record<string, unknown>;
    if (typeof fields.message === "string") {
      return fields.message;
    }
  }
  return String(error);
}
