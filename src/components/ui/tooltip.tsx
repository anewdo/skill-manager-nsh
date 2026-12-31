import type { JSX } from "nsh";
import { Tooltip as BaseTooltip, type Align, type Placement } from "nsh/base";
import { cx } from "./cx";

export interface TooltipProps {
  variant?: "default" | "detail";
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
        "rounded-(--radius-md) border border-border bg-popover transition-all duration-150 ease-snappy",
        props.variant === "detail" ? "px-3 py-2 shadow-raised" : "px-2.5 py-1.5 shadow-overlay",
        props.class,
      )}
      startingClass={props.variant === "detail" ? "translate-y-1 scale-95 opacity-0" : "scale-95 opacity-0"}
      endingClass={props.variant === "detail" ? "translate-y-1 scale-95 opacity-0" : "scale-95 opacity-0"}
    >
      {props.children}
    </BaseTooltip>
  );
}
