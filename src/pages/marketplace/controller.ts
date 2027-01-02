import { cleanup, computed, linkedSignal, openUrl, resource, signal, type ListRef, type ScrollEvent } from "nsh";
import { appError, toAppError } from "../../lib/errors";
import { fetchLeaderboard, loadSkillPreview, searchMarket } from "../../lib/market";
import { appDataDirectory } from "../../lib/paths";
import type { MarketplaceSkill, SkillPreview } from "../../lib/types";
import type { AppStore } from "../../store";
import { createMarketAvatars } from "./avatars";
import {
  SEARCH_LIMIT,
  availableAuthors,
  filterByAuthor,
  filterBySource,
  githubOwner,
  marketplaceDetailUrl,
  type SourceFilter,
} from "./model";

const SEARCH_DELAY_MS = 350;
const PREVIEW_LOADING_DELAY_MS = 150;

/** How far the grid scrolls down before the back-to-top button shows, in points. */
const BACK_TO_TOP_THRESHOLD = 30;

export type MarketplaceController = ReturnType<typeof createMarketplaceController>;

/** The marketplace page's state: the ranking or search shown, and the preview open. */
export function createMarketplaceController(store: AppStore) {
  const listSource = signal({ query: "" });
  const query = signal("");
  const authorFilter = signal("all");
  const appliedQuery = () => listSource().query;
  const listResource = resource(listSource, async (source, { refetching, signal: cancellation }): Promise<MarketplaceSkill[] | null> => {
    if (source.query !== "") return searchMarket(source.query, SEARCH_LIMIT, refetching);
    const result = await fetchLeaderboard(refetching);
    if (!cancellation.aborted && authorFilter() !== "all"
      && !availableAuthors(result).some((author) => author.owner === authorFilter())) {
      authorFilter.set("all");
    }
    return result;
  });
  const entries = () => listResource() ?? null;
  const loading = listResource.loading;
  const loadError = () => listResource.error() == null ? null : toAppError(listResource.error());

  const previewEntry = signal<MarketplaceSkill | null>(null);
  const previewUrl = computed(() => {
    const entry = previewEntry();
    return entry === null ? null : marketplaceDetailUrl(entry);
  });
  const previewOpen = signal(false);
  const previewLoading = signal(false);
  // Keep the request stable when its resolved lineage updates the displayed entry.
  const previewRequest = signal<MarketplaceSkill | null>(null);
  const previewResource = resource(previewRequest, async (entry, { signal: cancellation }): Promise<SkillPreview | null> => {
    try {
      const result = await loadSkillPreview(entry.lineage, {
        skills: store.skills(), dataDir: appDataDirectory(), signal: cancellation,
      });
      if (!cancellation.aborted) {
        const resolved = { ...entry, lineage: {
          ...result.source, marketplaceSkillId: entry.lineage.marketplaceSkillId,
        } };
        previewEntry.set(resolved);
        listResource.mutate(entries()?.map((item) => item.id === entry.id ? resolved : item) ?? null);
      }
      return result;
    } finally {
      if (!cancellation.aborted) {
        stopPreviewTimer();
        previewLoading.set(false);
      }
    }
  });
  const preview = () => previewResource() ?? null;
  const previewError = () => previewResource.error() == null ? null : toAppError(previewResource.error());

  const avatars = createMarketAvatars();

  const grid = signal<ListRef | null>(null);
  const scrolled = signal(false);

  const searching = computed(() => appliedQuery() !== "");
  const authors = computed(() => searching() ? [] : availableAuthors(entries() ?? []));
  const authorEntries = computed(() => searching() ? entries() ?? [] : filterByAuthor(entries() ?? [], authorFilter()));
  const sourceCounts = computed(() => {
    const counts = { all: authorEntries().length, github: 0, well_known: 0 };
    for (const entry of authorEntries()) {
      if (entry.lineage.sourceType === "github") counts.github += 1;
      if (entry.lineage.sourceType === "well_known") counts.well_known += 1;
    }
    return counts;
  });
  const showSourceFilter = computed(() => sourceCounts().github > 0 && sourceCounts().well_known > 0);
  const sourceFilter = linkedSignal((): SourceFilter => { showSourceFilter(); return "all"; });
  const filtered = computed(() => filterBySource(authorEntries(), sourceFilter()));
  const showAvatars = computed(() => store.settings()?.showMarketAvatars !== false);

  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let previewTimer: ReturnType<typeof setTimeout> | null = null;
  function stopSearchTimer(): void {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
  }

  function applyQuery(term: string): void {
    stopSearchTimer();
    if (term === appliedQuery()) {
      return;
    }
    avatars.retry();
    listSource.set({ query: term });
  }

  /** The search field changed: searches once typing pauses, at once when emptied. */
  function editQuery(value: string): void {
    query.set(value);
    stopSearchTimer();
    if (value.trim() === "") {
      applyQuery("");
      return;
    }
    searchTimer = setTimeout(() => applyQuery(query().trim()), SEARCH_DELAY_MS);
  }

  function submitQuery(): void {
    applyQuery(query().trim());
  }

  function refresh(): void {
    avatars.retry();
    listResource.refetch();
  }

  function status(entry: MarketplaceSkill) {
    return store.installStatus(entry.lineage);
  }

  function install(entry: MarketplaceSkill, currentPreview?: SkillPreview): void {
    store.startInstall(entry.lineage, { name: entry.name, source: entry.source }, currentPreview);
  }

  function selectAuthor(owner: string): void {
    authorFilter.set(owner);
    scrollToTop();
  }

  function avatarOwner(entry: MarketplaceSkill): string | null {
    return showAvatars() ? githubOwner(entry) : null;
  }

  /** Turns the owner avatars on the cards on or off, saved app-wide. */
  async function setShowAvatars(value: boolean): Promise<void> {
    try {
      await store.saveSettings({ show_market_avatars: value });
    } catch (error) {
      store.notify({ tone: "error", title: store.text("operation.failed"), message: store.errorText(toAppError(error)) });
    }
  }

  /** Keeps the grid's ref, so the back-to-top button can scroll it. */
  function attachGrid(ref: ListRef): void {
    grid.set(ref);
  }

  /** Shows the back-to-top button once the grid has scrolled down far enough. */
  function trackScroll(event: ScrollEvent): void {
    const past = event.offset.y > BACK_TO_TOP_THRESHOLD;
    if (past !== scrolled()) {
      scrolled.set(past);
    }
  }

  function scrollToTop(): void {
    grid()?.scrollToOffset({ offset: 0, animated: true });
  }

  function stopPreviewTimer(): void {
    if (previewTimer !== null) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
  }

  /** 显式打开预览，已安装内容由后端读取本地文件。 */
  function openPreview(entry: MarketplaceSkill): void {
    stopPreviewTimer();
    previewEntry.set(entry);
    previewOpen.set(true);
    previewResource.mutate(null);
    previewLoading.set(false);
    previewTimer = setTimeout(() => {
      previewTimer = null;
      previewLoading.set(true);
    }, PREVIEW_LOADING_DELAY_MS);
    previewRequest.set({ ...entry });
  }

  function closePreview(): void {
    previewRequest.set(null);
    stopPreviewTimer();
    previewLoading.set(false);
    previewOpen.set(false);
  }

  async function openMarketplaceDetail(): Promise<void> {
    const url = previewUrl();
    if (url === null) return;
    try {
      if (!(await openUrl(url)).opened) {
        throw appError("INTERNAL", "failed to open the skills.sh detail page");
      }
    } catch (error) {
      store.notify({ tone: "error", title: store.text("operation.failed"), message: store.errorText(toAppError(error)) });
    }
  }

  /** Drops what the preview showed, once it is gone. */
  function previewClosed(): void {
    if (!previewOpen()) {
      previewEntry.set(null);
      previewResource.mutate(null);
      previewLoading.set(false);
    }
  }

  cleanup(() => {
    stopSearchTimer();
    stopPreviewTimer();
  });

  return {
    query,
    authors,
    authorFilter,
    selectAuthor,
    sourceFilter,
    sourceCounts,
    showSourceFilter,
    entries,
    filtered,
    loading,
    loadError,
    searching,
    editQuery,
    submitQuery,
    refresh,
    status,
    install,
    avatarOwner,
    showAvatars,
    setShowAvatars,
    avatars,
    scrolled,
    attachGrid,
    trackScroll,
    scrollToTop,
    previewEntry,
    previewUrl,
    previewOpen,
    preview,
    previewLoading,
    previewError,
    openPreview,
    openMarketplaceDetail,
    closePreview,
    previewClosed,
  };
}
