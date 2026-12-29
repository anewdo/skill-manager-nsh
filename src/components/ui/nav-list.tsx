import type { JSX } from "nsh";
import { Tabs } from "nsh/base";
import { cx } from "./cx";

export interface NavListProps {
  children?: JSX.Element;
  /** What screen readers call this navigation group. */
  label?: string;
  /** Layout classes only. */
  class?: string;
  testID?: string;
}

/** A vertical list of navigation rows with Up/Down arrow-key navigation. */
export function NavList(props: NavListProps) {
  return (
    <Tabs
      orientation="vertical"
      class={cx("flex-col gap-0.5", props.class)}
      accessibilityLabel={props.label}
      testID={props.testID}
    >
      {props.children}
    </Tabs>
  );
}
