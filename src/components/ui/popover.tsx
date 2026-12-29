import type { JSX } from "nsh";
import { Popover as BasePopover, type Align, type Placement } from "nsh/base";
import { cx } from "./cx";

export interface PopoverProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  placement?: Placement;
  align?: Align;
  offset?: number;
  margin?: number;
  /** What opens the popover; usually a `Pressable` or `Button`. */
  trigger: JSX.Element;
  children?: JSX.Element;
  /** Padding preset of the popup surface, default `"sm"`. */
  padding?: "none" | "sm";
  /** Layout classes only: width, overflow or maximum height. */
  class?: string;
}

/** A themed floating surface anchored to its trigger. */
export function Popover(props: PopoverProps) {
  return (
    <BasePopover
      open={props.open}
      onOpenChange={(event) => props.onOpenChange?.(event.open)}
      placement={props.placement}
      align={props.align}
      offset={props.offset}
      margin={props.margin}
      popupClass={cx(
        "rounded-(--radius-md) border border-border bg-popover shadow-overlay transition-all duration-150 ease-snappy",
        props.padding === "none" ? "p-0" : "p-1",
        props.class,
      )}
      popupStartingClass="scale-95 opacity-0"
      popupEndingClass="scale-95 opacity-0"
      trigger={props.trigger}
    >
      {props.children}
    </BasePopover>
  );
}
