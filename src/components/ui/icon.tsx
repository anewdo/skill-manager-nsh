import { Icon as NshIcon } from "nsh-icon";
import { cx } from "./cx";

/** The theme tokens an icon may take its color from. */
export type IconColor =
  | "background"
  | "foreground"
  | "muted-foreground"
  | "primary"
  | "primary-foreground"
  | "secondary-foreground"
  | "accent-foreground"
  | "card-foreground"
  | "popover-foreground"
  | "destructive"
  | "success"
  | "warning"
  | "info";

const colorClass: Record<IconColor, string> = {
  background: "text-background",
  foreground: "text-foreground",
  "muted-foreground": "text-muted-foreground",
  primary: "text-primary",
  "primary-foreground": "text-primary-foreground",
  "secondary-foreground": "text-secondary-foreground",
  "accent-foreground": "text-accent-foreground",
  "card-foreground": "text-card-foreground",
  "popover-foreground": "text-popover-foreground",
  destructive: "text-destructive",
  success: "text-success",
  warning: "text-warning",
  info: "text-info",
};

export interface IconProps {
  /** A constant from `nsh-icon-lucide`, or the URL / `data:` URI of a `currentColor` SVG. */
  icon: string;
  /** Its drawn size in points, default 16. */
  size?: number;
  /** The theme token it is drawn in, default `muted-foreground`. */
  color?: IconColor;
  /** Layout classes only, such as rotation. */
  class?: string;
  accessibilityLabel?: string;
  testID?: string;
}

/** An icon of the `nsh-icon` renderer tinted with a theme token. */
export function Icon(props: IconProps) {
  return (
    <NshIcon
      icon={props.icon}
      size={props.size ?? 16}
      label={props.accessibilityLabel}
      class={cx(colorClass[props.color ?? "muted-foreground"], props.class)}
      testID={props.testID}
    />
  );
}
