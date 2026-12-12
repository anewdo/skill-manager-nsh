import { computed, Scroll, View } from "nsh";
import { Button as BaseButton, Collapsible, Tab, Tabs } from "nsh/base";
import { AgentBrand } from "../components/agent-brand";
import { Icon, type IconName } from "../components/icon";
import { cx, Label } from "../components/ui";
import type { MessageKey } from "../i18n";
import type { AppStore } from "../store";
import { OperationsIndicator } from "./OperationsIndicator";

/** The pages the app has. */
export type PageId =
  | "library"
  | "marketplace"
  | "agents"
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

/**
 * One navigation row. The row itself stays quiet; the list's indicator is
 * what marks the current page, so the mark travels between rows.
 */
const navRowClass =
  "group w-full flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-2 " +
  "transition-colors duration-150 ease-snappy";

/** The row under the pointer answers; the selected one is left to its pill. */
const navHoverClass = "hover:bg-sidebar-accent/60";

const navLabelClass =
  "transition-colors duration-150 group-selected:font-medium group-selected:text-primary-foreground";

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

  return (
    <View class="w-[220px] gap-4 border-r border-sidebar-border bg-sidebar px-3 pt-4 pb-3">
      <View class="flex-row items-center gap-2.5 px-2">
        <View class="h-7 w-7 items-center justify-center rounded-(--radius-md) bg-primary shadow-sm">
          <Icon name="package" size={16} color="primary-foreground" />
        </View>
        <View class="flex-1 gap-0.5">
          <Label variant="strong">{text("app.title")}</Label>
        </View>
      </View>

      <View class="gap-2">
        <Tabs
          class="flex-col gap-0.5"
          indicatorClass="inset-x-0 rounded-(--radius-md) bg-primary shadow-pill"
        >
          <Each of={navEntries}>
            {(entry) => {
              const selected = () => props.current === entry().page;
              return (
                <Tab
                  selected={selected()}
                  onPress={() => props.onNavigate(entry().page)}
                  class={cx(navRowClass, selected() ? undefined : navHoverClass)}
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
        <View class="gap-0.5 border-t border-sidebar-border pt-2" testID="workspace-section">
          <Collapsible
            open={!collapsed()}
            reveal
            content={
              <Scroll class="max-h-[280px]">
                <Tabs
                  class="flex-col gap-0.5"
                  indicatorClass="inset-x-0 rounded-(--radius-md) bg-primary shadow-pill"
                >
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
                            "group w-full flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-1.5 transition-colors duration-150 ease-snappy",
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
            }
          >
            <BaseButton
              class="w-full flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-2 transition-colors duration-150 ease-snappy hover:bg-sidebar-accent/60"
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
                class={cx(
                  "transition-transform duration-200 ease-snappy",
                  collapsed() ? "rotate-0" : "rotate-90",
                )}
              />
            </BaseButton>
          </Collapsible>
        </View>
      </View>

      <View class="flex-1" />
      <OperationsIndicator store={props.store} />
    </View>
  );
}
