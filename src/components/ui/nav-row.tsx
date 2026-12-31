import { View, type JSX } from "nsh";
import { Tab } from "nsh/base";
import { cx } from "./cx";
import { Label } from "./text";

export interface NavRowProps {
  selected: boolean;
  onPress: () => void;
  label: string;
  children?: JSX.Element;
  /** The brand or icon shown before the label. */
  leading?: JSX.Element;
  /** Secondary controls revealed on hover or keyboard focus. */
  actions?: JSX.Element;
  variant?: "default" | "sidebar";
  /** Layout classes only: padding and the row's height. */
  class?: string;
  testID?: string;
}

const navSelectedClass = "selected:bg-primary selected:shadow-pill";
const navLabelClass =
  "group-selected:font-medium group-selected:text-primary-foreground";

/** One navigation row; the selected row paints its own pill. */
export function NavRow(props: NavRowProps) {
  const hoverClass = () => props.variant === "sidebar" ? "hover:bg-sidebar-accent/60" : "hover:bg-accent/60";
  const tab = (
    <Tab
      selected={props.selected}
      onPress={() => props.onPress()}
      class={cx(
        "group flex-row items-center gap-2.5 rounded-(--radius-md)",
        props.actions ? "min-w-0 flex-1" : "w-full",
        !props.actions && navSelectedClass,
        props.selected || props.actions ? undefined : hoverClass(),
        props.class,
      )}
      testID={props.testID}
    >
      {props.children ?? (
        <>
          {props.leading}
          <Label lines={1} tone="muted" class={cx("flex-1", navLabelClass)}>
            {props.label}
          </Label>
        </>
      )}
    </Tab>
  );
  return props.actions ? (
    <View
      class={cx(
        "group w-full flex-row items-center gap-0.5 rounded-(--radius-md) pr-1.5",
        props.selected ? "bg-primary shadow-pill" : hoverClass(),
      )}
    >
      {tab}
      <View class="flex-row items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
        {props.actions}
      </View>
    </View>
  ) : tab;
}
