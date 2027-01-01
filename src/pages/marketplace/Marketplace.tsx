import { List, View, windowSize } from "nsh";
import { ArrowUp, BookOpen, RefreshCw, Search, SearchX, Store, Upload } from "nsh-icon-lucide";
import { githubMark } from "../../components/brand-icons";
import {
  Banner,
  Button,
  EmptyState,
  FloatingButton,
  Label,
  Notices,
  Page,
  PageTabs,
  Segmented,
  SkeletonCards,
  Switch,
  TextField,
  Toolbar,
  Tooltip,
} from "../../components/ui";
import type { MessageKey } from "../../i18n";
import { formatCount } from "../../lib/format";
import type { MarketplaceSkill } from "../../lib/types";
import { gridColumnsFor } from "../../lib/window";
import type { AppStore } from "../../store";
import { MarketCard } from "./components/MarketCard";
import { MarketAvatar } from "./components/MarketAvatar";
import { LocalImportPanel } from "./components/LocalImportPanel";
import { PreviewModal } from "./components/PreviewModal";
import { UrlImportPanel } from "./components/UrlImportPanel";
import { createImportController, type MarketplaceTab } from "./import-controller";
import { createMarketplaceController } from "./controller";
import { sourceFilters, type SourceFilter } from "./model";

const tabs: MarketplaceTab[] = ["square", "local", "url"];

const sourceKeys: Record<SourceFilter, MessageKey> = {
  all: "marketplace.sourceFilter.all",
  github: "marketplace.sourceFilter.github",
  well_known: "marketplace.sourceFilter.well_known",
};

const tabKeys: Record<MarketplaceTab, MessageKey> = {
  square: "marketplace.tab.square",
  local: "marketplace.tab.local",
  url: "marketplace.tab.url",
};

const tabIcons: Record<MarketplaceTab, string> = {
  square: BookOpen,
  local: Upload,
  url: githubMark,
};

export function MarketplacePage(props: { store: AppStore; onOpenLibrary: (id: string) => void }) {
  const text = props.store.text;
  const c = createMarketplaceController(props.store);
  const imp = createImportController(props.store);

  return (
    <Page>
      <PageTabs
        options={tabs}
        value={imp.tab()}
        label={(tab) => text(tabKeys[tab])}
        icon={(tab) => tabIcons[tab]}
        onChange={imp.selectTab}
        class="pt-3"
        testID="marketplace-tab"
      />

      <If when={imp.tab() === "square"}>
        {() => (
          <View class="flex-1 pt-2">
            <Toolbar>
              <TextField
                class="min-w-0 flex-1 max-w-[320px]"
                icon={Search}
                value={c.query()}
                placeholder={text("marketplace.searchPlaceholder")}
                clearLabel={text("common.clear")}
                onChange={c.editQuery}
                onSubmit={c.submitQuery}
                testID="marketplace-search"
              />
              <Button
                label={text("common.refresh")}
                icon={RefreshCw}
                busy={c.loading()}
                onPress={c.refresh}
                testID="marketplace-refresh"
              />
              <View class="ml-auto items-end">
                <If when={c.entries() !== null}>
                  {() => (
                    <Label variant="caption" tone="muted">
                      {text("marketplace.resultCount", { count: formatCount(c.filtered().length) })}
                    </Label>
                  )}
                </If>
              </View>
            </Toolbar>

            <Toolbar>
              <View class="min-w-0 flex-1 gap-2">
                <If when={!c.searching() && c.authors().length > 0}>
                  {() => (
                    <Segmented
                      options={["all", ...c.authors().map((author) => author.owner)]}
                      value={c.authorFilter()}
                      label={(owner) => owner === "all" ? text("marketplace.authorFilter.all")
                        : c.authors().find((author) => author.owner === owner)?.name ?? owner}
                      leading={(owner) => owner !== "all" && c.showAvatars() ? (
                        <MarketAvatar
                          owner={owner}
                          avatars={c.avatars}
                          size="sm"
                          testID={`market-author-avatar-${owner}`}
                        />
                      ) : undefined}
                      wrap
                      onChange={c.selectAuthor}
                      testID="marketplace-author"
                    />
                  )}
                </If>
                <If when={c.showSourceFilter()}>
                  {() => (
                    <View class="flex-row">
                      <Segmented
                        options={sourceFilters}
                        value={c.sourceFilter()}
                        label={(option) => `${text(sourceKeys[option])} (${formatCount(c.sourceCounts()[option])})`}
                        tooltip={(option) => option === "well_known" ? (
                          <Tooltip class="max-w-[320px]">
                            <Label variant="caption">{text("marketplace.sourceFilter.wellKnownHint")}</Label>
                          </Tooltip>
                        ) : undefined}
                        onChange={(value) => c.sourceFilter.set(value)}
                        testID="marketplace-source"
                      />
                    </View>
                  )}
                </If>
              </View>
              <View class="flex-row items-center gap-2">
                <Label variant="caption" tone="muted">
                  {text("marketplace.showAvatars")}
                </Label>
                <Switch
                  size="sm"
                  checked={c.showAvatars()}
                  label={text("marketplace.showAvatars")}
                  onChange={(checked) => void c.setShowAvatars(checked)}
                  testID="marketplace-show-avatars"
                />
              </View>
            </Toolbar>

            <If when={c.loadError()}>
              {(error) => (
                <View class="pb-3">
                  <Notices>
                    <Banner
                      tone="danger"
                      message={props.store.errorText(error())}
                      testID="marketplace-error"
                    >
                      <Button
                        label={text("common.retry")}
                        variant="ghost"
                        size="sm"
                        onPress={c.refresh}
                      />
                    </Banner>
                  </Notices>
                </View>
              )}
            </If>

            <If when={c.entries() === null && c.loading()}>
              {() => <SkeletonCards columns={gridColumnsFor(windowSize().width)} />}
            </If>

            <If when={c.entries() !== null && c.filtered().length === 0}>
              {() => (
                <EmptyState
                  icon={c.searching() ? SearchX : Store}
                  title={c.searching() ? text("common.noMatches") : text("common.noSkills")}
                  hint={c.searching() ? undefined : text("marketplace.emptyHint")}
                />
              )}
            </If>

            <If when={c.filtered().length > 0}>
              {() => (
                <View class="relative flex-1">
                  <List<MarketplaceSkill>
                    each={c.filtered()}
                    numColumns={gridColumnsFor(windowSize().width)}
                    estimatedItemSize={116}
                    class="flex-1"
                    contentClass="gap-3 px-6 pt-2 pb-6"
                    ref={c.attachGrid}
                    onScroll={c.trackScroll}
                    testID="marketplace-grid"
                  >
                    {(entry) => (
                      <MarketCard
                        entry={entry()}
                        status={c.status(entry())}
                        avatarOwner={c.avatarOwner(entry())}
                        avatars={c.avatars}
                        text={text}
                        onPreview={(item) => void c.openPreview(item)}
                        onInstall={(item) => c.install(item)}
                      />
                    )}
                  </List>
                  <If when={c.scrolled()}>
                    {() => (
                      <FloatingButton
                        icon={ArrowUp}
                        label={text("marketplace.backToTop")}
                        class="absolute right-6 bottom-6"
                        onPress={c.scrollToTop}
                        testID="marketplace-back-to-top"
                      />
                    )}
                  </If>
                </View>
              )}
            </If>
          </View>
        )}
      </If>

      <If when={imp.tab() === "local"}>
        {() => <LocalImportPanel store={props.store} controller={imp} />}
      </If>

      <If when={imp.tab() === "url"}>
        {() => <UrlImportPanel store={props.store} controller={imp.url} onOpenLibrary={props.onOpenLibrary} />}
      </If>

      <PreviewModal store={props.store} controller={c} />
    </Page>
  );
}
