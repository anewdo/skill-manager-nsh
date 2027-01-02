import type { JSX, StyleProp, ViewStyle } from "nsh";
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
  padding?: "none" | "sm" | "md";
  variant?: "default" | "raised";
  /** Layout classes only: width, overflow or maximum height. */
  class?: string;
  style?: StyleProp<ViewStyle>;
}

const paddingClass = { none: "p-0", sm: "p-1", md: "p-2" };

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
        "border border-border bg-popover shadow-overlay transition-all",
        props.variant === "raised"
          ? "rounded-(--radius-lg) duration-200 ease-emph"
          : "rounded-(--radius-md) duration-150 ease-snappy",
        paddingClass[props.padding ?? "sm"],
        props.class,
      )}
      popupStartingClass={props.variant === "raised" ? "translate-y-2 scale-95 opacity-0" : "scale-95 opacity-0"}
      popupStyle={props.style}
      popupEndingClass={props.variant === "raised" ? "translate-y-1 scale-95 opacity-0" : "scale-95 opacity-0"}
      trigger={props.trigger}
    >
      {props.children}
    </BasePopover>
  );
}
