import { computed, Scroll, View } from "nsh";
import { Button as BaseButton, ResizablePanel, ResizablePanelGroup, Tab, Tabs } from "nsh/base";
import { AgentBrand } from "../components/agent-brand";
import { Icon, type IconName } from "../components/icon";
import { cx, Label } from "../components/ui";
import type { MessageKey } from "../i18n";
import {
  DEFAULT_SIDEBAR_PRESETS_HEIGHT,
  DEFAULT_SIDEBAR_WORKSPACE_HEIGHT,
  SIDEBAR_PRESETS_MIN_HEIGHT,
  SIDEBAR_WORKSPACE_MIN_HEIGHT,
} from "../lib/settings";
import type { AppStore } from "../store";
import { OperationsIndicator } from "./OperationsIndicator";
import { PresetSection } from "./PresetSection";

/** The pages the app has. */
export type PageId =
  | "library"
  | "marketplace"
  | "agents"
  | "presets"
  | "agent-management"
  | "settings";

interface NavEntry {
  page: PageId;
  icon: IconName;
  label: MessageKey;
}

const navEntries: NavEntry[] = [
  { page: "marketplace", icon: "download", label: "nav.marketplace" },
  { page: "library", icon: "library", label: "nav.library" },
  { page: "agent-management", icon: "bot", label: "nav.agentManagement" },
  { page: "settings", icon: "settings", label: "nav.settings" },
];

/** One navigation row; the selected row paints its own pill. */
const navRowClass =
  "group w-full flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-2";

/** The row under the pointer answers; the selected one is left to its pill. */
const navHoverClass = "hover:bg-sidebar-accent/60";

const navSelectedClass = "selected:bg-primary selected:shadow-pill";

const navLabelClass =
  "group-selected:font-medium group-selected:text-primary-foreground";

/** The line the resizable group keeps between its panels on desktop. */
const SIDEBAR_PANEL_GAP = 1;

/** The Operations indicator's button: a text line, its padding and its border. */
const OPERATIONS_PLACEHOLDER_CLASS = "min-h-[38px] shrink-0";

export interface SidebarProps {
  store: AppStore;
  current: PageId;
  onNavigate: (page: PageId) => void;
}

export function Sidebar(props: SidebarProps) {
  const text = props.store.text;
  const visibleAgents = computed(() =>
    props.store.agents().filter((agent) => agent.visible),
  );
  const collapsed = () => props.store.agentsCollapsed();
  const workspaceHeight = () =>
    props.store.settings()?.sidebar_workspace_height ?? DEFAULT_SIDEBAR_WORKSPACE_HEIGHT;
  const presetsHeight = () =>
    props.store.settings()?.sidebar_presets_height ?? DEFAULT_SIDEBAR_PRESETS_HEIGHT;
  const sectionsHeight = () =>
    collapsed()
      ? presetsHeight()
      : workspaceHeight() + SIDEBAR_PANEL_GAP + presetsHeight();

  return (
    <View class="h-full w-[220px] gap-4 border-r border-sidebar-border bg-sidebar px-3 pt-4 pb-3">
      <View class="shrink-0 flex-row items-center gap-2.5 px-2">
        <View class="h-7 w-7 items-center justify-center rounded-(--radius-md) bg-primary shadow-sm">
          <Icon name="package" size={16} color="primary-foreground" />
        </View>
        <View class="flex-1 gap-0.5">
          <Label variant="strong">{text("app.title")}</Label>
        </View>
      </View>

      <View class="min-h-0 flex-1 gap-2">
        <Tabs class="shrink-0 flex-col gap-0.5">
          <Each of={navEntries}>
            {(entry) => {
              const selected = () => props.current === entry().page;
              return (
                <Tab
                  selected={selected()}
                  onPress={() => props.onNavigate(entry().page)}
                  class={cx(
                    navRowClass,
                    navSelectedClass,
                    selected() ? undefined : navHoverClass,
                  )}
                  testID={`nav-${entry().page}`}
                >
                  <Icon
                    name={entry().icon}
                    color={selected() ? "primary-foreground" : "muted-foreground"}
                  />
                  <Label tone="muted" class={navLabelClass}>
                    {text(entry().label)}
                  </Label>
                </Tab>
              );
            }}
          </Each>
        </Tabs>

        {/* The workspace every Agent shares, divided from the pages around it. */}
        <View
          class="min-h-0 gap-0.5 border-t border-sidebar-border pt-2"
          testID="workspace-section"
        >
          <BaseButton
            class="w-full shrink-0 flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-2 hover:bg-sidebar-accent/60"
            accessibilityLabel={collapsed() ? text("agents.expand") : text("agents.collapse")}
            onPress={() => props.store.setAgentsCollapsed(!collapsed())}
            testID="agents-toggle"
          >
            <Icon
              name="bot"
              color={props.current === "agents" ? "primary" : "muted-foreground"}
            />
            <Label
              tone={props.current === "agents" ? "default" : "muted"}
              class={cx("flex-1", props.current === "agents" ? "font-medium" : null)}
            >
              {text("nav.agents")}
            </Label>
            <Icon
              name="chevronRight"
              size={14}
              color="muted-foreground"
              class={collapsed() ? "rotate-0" : "rotate-90"}
            />
          </BaseButton>

          {/* The Agent list and the Presets section keep the heights they were dragged to; the divider between them drags. */}
          <View class="min-h-0 shrink" style={{ height: sectionsHeight() }}>
            <ResizablePanelGroup
              axis="vertical"
              handleClass="bg-sidebar-border group-hover:bg-primary/50 group-active:bg-primary"
              handleAccessibilityLabel={text("nav.resizeSections")}
              onResize={({ sizes }) => {
                if (sizes.length === 2) {
                  void props.store.setSidebarSectionHeights(sizes[0], sizes[1]);
                }
              }}
            >
              <ResizablePanel
                size={workspaceHeight()}
                minSize={SIDEBAR_WORKSPACE_MIN_HEIGHT}
                visible={!collapsed()}
              >
                <Scroll class="min-h-0 flex-1">
                  <Tabs class="flex-col gap-0.5">
                    <Each of={visibleAgents()} key={(agent) => agent.key}>
                      {(agent) => {
                        const selected = () =>
                          props.current === "agents" &&
                          props.store.selectedAgentKey() === agent().key;
                        return (
                          <Tab
                            selected={selected()}
                            onPress={() => {
                              props.store.selectAgent(agent().key);
                              props.onNavigate("agents");
                            }}
                            class={cx(
                              "group w-full flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-1.5",
                              navSelectedClass,
                              selected() ? undefined : navHoverClass,
                            )}
                            testID={`nav-agent-${agent().key}`}
                          >
                            <AgentBrand agentKey={agent().key} size={20} />
                            <Label lines={1} tone="muted" class={cx("flex-1", navLabelClass)}>
                              {agent().display_name}
                            </Label>
                          </Tab>
                        );
                      }}
                    </Each>
                  </Tabs>
                  <If when={visibleAgents().length === 0}>
                    {() => (
                      <View class="gap-0.5 px-3 py-2">
                        <Label variant="caption" tone="muted">
                          {text("agents.noneVisible")}
                        </Label>
                        <Label variant="caption" tone="muted">
                          {text("agents.noneVisibleHint")}
                        </Label>
                      </View>
                    )}
                  </If>
                </Scroll>
              </ResizablePanel>
              <ResizablePanel
                size={presetsHeight()}
                minSize={SIDEBAR_PRESETS_MIN_HEIGHT}
                class={collapsed() ? "border-t border-sidebar-border" : undefined}
              >
                <PresetSection
                  store={props.store}
                  current={props.current}
                  onNavigate={props.onNavigate}
                />
              </ResizablePanel>
            </ResizablePanelGroup>
          </View>
        </View>
      </View>

      {/* The queue's place at the foot of the sidebar stays taken while nothing runs. */}
      <View class={OPERATIONS_PLACEHOLDER_CLASS}>
        <OperationsIndicator store={props.store} />
      </View>
    </View>
  );
}
