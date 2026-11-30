import { computed, Scroll, View } from "nsh";
import { Button as BaseButton, Tab, Tabs } from "nsh/base";
import { AgentBrand } from "../components/agent-brand";
import { Icon, type IconName } from "../components/icon";
import { cx, IconButton, Label } from "../components/ui";
import type { MessageKey } from "../i18n";
import type { AppStore } from "../store";
import { AgentsManagerModal } from "./AgentsManagerModal";
import { OperationsIndicator } from "./OperationsIndicator";

/** The pages the app has. */
export type PageId = "library" | "marketplace" | "agents" | "settings";

interface NavEntry {
  page: PageId;
  icon: IconName;
  label: MessageKey;
}

const navEntries: NavEntry[] = [
  { page: "marketplace", icon: "download", label: "nav.marketplace" },
  { page: "library", icon: "library", label: "nav.library" },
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
      <View class="flex-col gap-0.5">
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

          <View
            class={cx(
              "flex-row items-center gap-1 rounded-(--radius) hover:bg-sidebar-accent",
              props.current === "agents" ? "bg-sidebar-accent" : null,
            )}
          >
            <BaseButton
              class="flex-1 flex-row items-center gap-2.5 rounded-(--radius) px-3 py-2"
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
            </BaseButton>
            <IconButton
              icon="settings2"
              size="md"
              label={text("agents.manage")}
              onPress={props.store.openAgentManager}
              testID="agents-manage"
            />
            <Icon
              name={collapsed() ? "chevronRight" : "chevronDown"}
              size={14}
              class="mr-3"
            />
          </View>
        </Tabs>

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
                  <View class="px-3 py-2">
                    <Label variant="caption" tone="muted">
                      {text("agents.noneVisible")}
                    </Label>
                  </View>
                )}
              </If>
            </Scroll>
          )}
        </If>
      </View>

      <View class="flex-1" />
      <OperationsIndicator store={props.store} />
      <AgentsManagerModal store={props.store} />
    </View>
  );
}
