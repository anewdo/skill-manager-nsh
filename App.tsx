import { mount, resource, signal, View, type JSX } from "nsh";
import { Scrollbar } from "nsh/base";
import { Application, displays, Window } from "nsh/desktop";
import { TasksNative } from "skills-manager-nsh-native";
import { Banner, Button, FloatingFeedbackArea, Label, Notices } from "./src/components/ui";
import { primaryWorkArea, startingWindowBounds } from "./src/lib/window";
import { AgentManagementPage } from "./src/pages/agent-management/AgentManagement";
import { AgentsPage } from "./src/pages/agents/Agents";
import { LibraryPage } from "./src/pages/library/Library";
import { MarketplacePage } from "./src/pages/marketplace/Marketplace";
import { PresetsPage } from "./src/pages/presets/Presets";
import { SettingsPage } from "./src/pages/settings/Settings";
import { Sidebar, type PageId } from "./src/shell/Sidebar";
import { DrawerToastLayer, Toasts } from "./src/shell/Toasts";
import { StatusBar } from "./src/shell/StatusBar";
import { createAppStore, type AppStore } from "./src/store";

/**
 * Keeps a page mounted once it has been opened and only hides it afterwards,
 * so switching back costs a style change instead of rebuilding the page.
 */
function PageSlot(props: {
  page: PageId;
  current: PageId;
  visited: ReadonlySet<PageId>;
  children: () => JSX.Element;
  onFeedbackBottom: (page: PageId, bottom: number) => void;
}) {
  const boundaries = new Map<object, number>();
  const feedbackArea = {
    update: (owner: object, bottom: number | null) => {
      if (bottom === null) boundaries.delete(owner);
      else boundaries.set(owner, bottom);
      props.onFeedbackBottom(props.page, Math.max(14, ...boundaries.values()));
    },
  };
  return (
    <If when={props.visited.has(props.page)}>
      {() => (
        <View
          class="flex-1"
          style={{ display: props.current === props.page ? "flex" : "none" }}
          testID={`page-${props.page}`}
        >
          <FloatingFeedbackArea.Provider value={feedbackArea}>
            {props.children()}
          </FloatingFeedbackArea.Provider>
        </View>
      )}
    </If>
  );
}

/** Sizes the window and centers it in the primary display's work area. */
function placeWindow(): void {
  const bounds = startingWindowBounds(primaryWorkArea(displays()));
  if (!bounds) {
    return;
  }
  Window.get("main")?.setBounds(bounds);
}

/** Thin bars over the content's edge that show while it scrolls or is pointed at. */
function useAppScrollbars(): void {
  Scrollbar.setTheme({
    mode: "hover",
    motion: { enter: 150, exit: 400 },
    vertical: {
      class: "absolute inset-y-0 right-0 w-3 items-end p-0.5",
      thumbClass: "w-1.5 rounded-full bg-muted-foreground opacity-50",
    },
    horizontal: {
      class: "absolute inset-x-0 bottom-0 h-3 items-end p-0.5",
      thumbClass: "h-1.5 rounded-full bg-muted-foreground opacity-50",
    },
  });
}

function App() {
  const store = createAppStore();
  const ready = resource(() => true, async () => {
    await store.start();
    return true;
  });
  Application.on("quit", () => TasksNative.shutdown());
  Application.on("reopen", () => Window.get("main")?.focus());
  placeWindow();
  useAppScrollbars();

  return (
    <View class="flex-1">
      <If when={ready.loading()}>
        {() => (
          <View class="flex-1 items-center justify-center">
            <Label tone="muted">{store.text("settings.data.opening")}</Label>
          </View>
        )}
      </If>
      <If when={ready.error()}>
        {() => (
          <View class="flex-1 justify-center px-6">
            <Banner tone="danger" message={store.text("settings.data.unavailable")}>
              <Button label={store.text("common.retry")} onPress={() => void ready.refetch()} />
            </Banner>
          </View>
        )}
      </If>
      <If when={ready()}>{() => <Workspace store={store} />}</If>
    </View>
  );
}

function Workspace(props: { store: AppStore }) {
  const store = props.store;
  const page = signal<PageId>("marketplace");
  const libraryFocusId = signal<string | null>(null);
  const visited = signal<ReadonlySet<PageId>>(new Set<PageId>(["marketplace"]));
  const drawerToastVisible = signal(false);
  const toastTops = signal<Partial<Record<PageId, number>>>({ marketplace: 160, library: 112 });
  const feedbackBottom = (current: PageId, bottom: number) => {
    if (toastTops()[current] !== bottom) toastTops.set({ ...toastTops(), [current]: bottom });
  };
  const openPage = (next: PageId): void => {
    if (!visited().has(next)) {
      visited.set(new Set([...visited(), next]));
    }
    page.set(next);
  };
  const openLibrary = (id: string): void => {
    libraryFocusId.set(id);
    openPage("library");
  };

  return (
    <DrawerToastLayer.Provider value={drawerToastVisible}>
      <View class="flex-1 bg-background">
        <View class="min-h-0 flex-1 flex-row">
          <Sidebar store={store} current={page()} onNavigate={openPage} />
          <View class="flex-1">
            <If when={store.settingsError()}>
              {(error) => (
                <View class="pt-4">
                  <Notices>
                    <Banner
                      tone="warning"
                      message={store.errorText(error())}
                    >
                      <Button
                        label={store.text("common.retry")}
                        variant="ghost"
                        size="sm"
                        onPress={() => void store.refreshSettings()}
                      />
                    </Banner>
                  </Notices>
                </View>
              )}
            </If>
            <PageSlot page="library" current={page()} visited={visited()} onFeedbackBottom={feedbackBottom}>
              {() => <LibraryPage store={store} onOpenMarketplace={() => openPage("marketplace")}
                focusSkillId={libraryFocusId()} onFocusHandled={() => libraryFocusId.set(null)} />}
            </PageSlot>
            <PageSlot page="marketplace" current={page()} visited={visited()} onFeedbackBottom={feedbackBottom}>
              {() => <MarketplacePage store={store} onOpenLibrary={openLibrary} />}
            </PageSlot>
            <PageSlot page="agents" current={page()} visited={visited()} onFeedbackBottom={feedbackBottom}>
              {() => (
                <AgentsPage
                  store={store}
                  onManageAgents={() => openPage("agent-management")}
                />
              )}
            </PageSlot>
            <PageSlot page="presets" current={page()} visited={visited()} onFeedbackBottom={feedbackBottom}>
              {() => <PresetsPage store={store} />}
            </PageSlot>
            <PageSlot page="agent-management" current={page()} visited={visited()} onFeedbackBottom={feedbackBottom}>
              {() => <AgentManagementPage store={store} />}
            </PageSlot>
            <PageSlot page="settings" current={page()} visited={visited()} onFeedbackBottom={feedbackBottom}>
              {() => <SettingsPage store={store} />}
            </PageSlot>
          </View>
        </View>
        <StatusBar store={store} onOpenLibrary={openLibrary} />
        <If when={!drawerToastVisible()}>
          {() => <Toasts store={store} top={toastTops()[page()] ?? 14} />}
        </If>
      </View>
    </DrawerToastLayer.Provider>
  );
}

mount(App);
