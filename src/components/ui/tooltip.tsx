import type { JSX } from "nsh";
import { Tooltip as BaseTooltip, type Align, type Placement } from "nsh/base";
import { cx } from "./cx";

export interface TooltipProps {
  children?: JSX.Element;
  placement?: Placement;
  align?: Align;
  offset?: number;
  /** Layout classes only, such as `max-w-*` or `w-*`. */
  class?: string;
}

/** Themed bubble passed to a control's `tooltip` prop. */
export function Tooltip(props: TooltipProps) {
  return (
    <BaseTooltip
      placement={props.placement ?? "top"}
      align={props.align ?? "center"}
      offset={props.offset ?? 4}
      class={cx(
        "rounded-(--radius-md) border border-border bg-popover px-2.5 py-1.5 shadow-overlay transition-all duration-150 ease-snappy",
        props.class,
      )}
      startingClass="scale-95 opacity-0"
      endingClass="scale-95 opacity-0"
    >
      {props.children}
    </BaseTooltip>
  );
}
