import { View } from "nsh";
import { Icon, type IconName } from "../components/icon";
import { Label, NavList, NavRow } from "../components/ui";
import type { MessageKey } from "../i18n";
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
  { page: "agents", icon: "folder", label: "nav.agents" },
  { page: "settings", icon: "settings", label: "nav.settings" },
];

/** The Operations indicator's button: a text line, its padding and its border. */
const OPERATIONS_PLACEHOLDER_CLASS = "min-h-[38px] shrink-0";

export interface SidebarProps {
  store: AppStore;
  current: PageId;
  onNavigate: (page: PageId) => void;
}

export function Sidebar(props: SidebarProps) {
  const text = props.store.text;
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
        <NavList class="shrink-0">
          <Each of={navEntries}>
            {(entry) => {
              const selected = () => props.current === entry().page;
              return (
                <NavRow
                  selected={selected()}
                  onPress={() => props.onNavigate(entry().page)}
                  label={text(entry().label)}
                  leading={
                    <Icon
                      name={entry().icon}
                      color={selected() ? "primary-foreground" : "muted-foreground"}
                    />
                  }
                  class="px-3 py-2"
                  hoverClass="hover:bg-sidebar-accent/60"
                  testID={`nav-${entry().page}`}
                />
              );
            }}
          </Each>
        </NavList>

        {/* Presets sit below a divider, taking only the height they need. */}
        <View class="min-h-0 shrink-0 gap-0.5 border-t border-sidebar-border pt-2">
          <PresetSection
            store={props.store}
            current={props.current}
            onNavigate={props.onNavigate}
          />
        </View>
      </View>

      {/* The queue's place at the foot of the sidebar stays taken while nothing runs. */}
      <View class={OPERATIONS_PLACEHOLDER_CLASS}>
        <OperationsIndicator store={props.store} />
      </View>
    </View>
  );
}
