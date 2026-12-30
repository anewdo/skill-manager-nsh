import type { JSX } from "nsh";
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
  /** Its hover surface, default `hover:bg-accent/60`. */
  hoverClass?: string;
  /** Layout classes only: padding and the row's height. */
  class?: string;
  testID?: string;
}

const navSelectedClass = "selected:bg-primary selected:shadow-pill";
const navLabelClass =
  "group-selected:font-medium group-selected:text-primary-foreground";

/** One navigation row; the selected row paints its own pill. */
export function NavRow(props: NavRowProps) {
  return (
    <Tab
      selected={props.selected}
      onPress={() => props.onPress()}
      class={cx(
        "group w-full flex-row items-center gap-2.5 rounded-(--radius-md)",
        navSelectedClass,
        props.selected ? undefined : (props.hoverClass ?? "hover:bg-accent/60"),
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
}
