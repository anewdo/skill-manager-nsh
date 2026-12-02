import { computed, Scroll, View } from "nsh";
import { Button as BaseButton, Tab, Tabs } from "nsh/base";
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
    <View class="w-[200px] gap-4 border-r border-sidebar-border bg-sidebar px-3 pt-5 pb-3">
      <Label variant="heading" class="px-3">
        {text("app.title")}
      </Label>
      <View class="gap-2">
        <Tabs class="flex-col gap-0.5">
          <Each of={navEntries}>
            {(entry) => (
              <Tab
                selected={props.current === entry().page}
                onPress={() => props.onNavigate(entry().page)}
                class="group w-full flex-row items-center gap-2.5 rounded-(--radius) px-3 py-2 hover:bg-sidebar-accent selected:bg-sidebar-accent"
                testID={`nav-${entry().page}`}
              >
                <Icon
                  name={entry().icon}
                  color={props.current === entry().page ? "primary" : "muted-foreground"}
                />
                <Label
                  tone="muted"
                  class="group-selected:text-foreground group-selected:font-medium"
                >
                  {text(entry().label)}
                </Label>
              </Tab>
            )}
          </Each>
        </Tabs>

        {/* The workspace every Agent shares, divided from the pages around it. */}
        <View class="gap-0.5 border-t border-b border-sidebar-border py-1" testID="workspace-section">
          <View
            class={cx(
              "flex-row items-center rounded-(--radius) hover:bg-sidebar-accent",
              props.current === "agents" ? "bg-sidebar-accent" : null,
            )}
          >
            <BaseButton
              class="flex-1 flex-row items-center gap-2.5 rounded-(--radius) px-3 py-2"
              accessibilityLabel={collapsed() ? text("agents.expand") : text("agents.collapse")}
              onPress={() => props.store.setAgentsCollapsed(!collapsed())}
              testID="agents-toggle"
            >
              <Label
                tone={props.current === "agents" ? "default" : "muted"}
                class={cx("flex-1", props.current === "agents" ? "font-medium" : null)}
              >
                {text("nav.agents")}
              </Label>
              <Icon
                name={collapsed() ? "chevronRight" : "chevronDown"}
                size={14}
                color={props.current === "agents" ? "primary" : "muted-foreground"}
              />
            </BaseButton>
          </View>

          <If when={!collapsed()}>
            {() => (
              <Scroll class="max-h-[280px]">
                <Tabs class="flex-col gap-0.5">
                  <Each of={visibleAgents()} key={(agent) => agent.key}>
                    {(agent) => (
                      <Tab
                        selected={
                          props.current === "agents" &&
                          props.store.selectedAgentKey() === agent().key
                        }
                        onPress={() => {
                          props.store.selectAgent(agent().key);
                          props.onNavigate("agents");
                        }}
                        class="group w-full flex-row items-center gap-2.5 rounded-(--radius) px-3 py-1.5 hover:bg-sidebar-accent selected:bg-sidebar-accent"
                        testID={`nav-agent-${agent().key}`}
                      >
                        <AgentBrand agentKey={agent().key} size={20} />
                        <Label
                          lines={1}
                          tone="muted"
                          class="flex-1 group-selected:text-foreground group-selected:font-medium"
                        >
                          {agent().display_name}
                        </Label>
                      </Tab>
                    )}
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
            )}
          </If>
        </View>
      </View>

      <View class="flex-1" />
      <OperationsIndicator store={props.store} />
    </View>
  );
}
