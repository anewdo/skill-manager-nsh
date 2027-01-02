import { View, type JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconColor } from "./icon";
import { cx } from "./cx";
import { Spinner } from "./feedback";
import { Label, type LabelTone } from "./text";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "soft"
  | "ghost"
  | "danger"
  | "success"
  | "warning";
export type ButtonSize = "sm" | "md" | "lg";

/**
 * Every button answers the pointer the same way: it settles on hover, gives
 * a little under the press and springs back, and shows the keyboard's ring.
 */
const buttonBase =
  "flex-row items-center justify-center gap-1.5 transition-all duration-150 ease-snappy " +
  "active:scale-(--press-scale) disabled:scale-100 disabled:opacity-45 " +
  "focus-visible:ring-2 focus-visible:ring-ring/40";

const buttonVariantClass: Record<ButtonVariant, string> = {
  primary:
    "bg-primary shadow-sm hover:bg-primary/90 hover:shadow-md active:bg-primary/85",
  secondary:
    "border border-border bg-card shadow-card hover:border-input hover:bg-accent/60 active:bg-accent",
  soft: "bg-primary/10 hover:bg-primary/15 active:bg-primary/20",
  ghost: "hover:bg-accent active:bg-accent/70",
  danger:
    "border border-destructive/25 bg-destructive/10 hover:border-destructive/40 hover:bg-destructive/15 active:bg-destructive/20",
  success:
    "border border-success/25 bg-success/10 hover:border-success/40 hover:bg-success/15 active:bg-success/20",
  warning:
    "border border-warning/25 bg-warning/10 hover:border-warning/40 hover:bg-warning/15 active:bg-warning/20",
};

const buttonSizeClass: Record<ButtonSize, string> = {
  sm: "h-(--control-h-sm) rounded-(--radius-md) px-2.5",
  md: "h-(--control-h) rounded-(--radius-md) px-3.5",
  lg: "h-9 rounded-(--radius-md) px-4",
};

const buttonTone: Record<ButtonVariant, LabelTone> = {
  primary: "onPrimary",
  secondary: "default",
  soft: "primary",
  ghost: "muted",
  danger: "danger",
  success: "success",
  warning: "warning",
};

const buttonIconColor: Record<ButtonVariant, IconColor> = {
  primary: "primary-foreground",
  secondary: "foreground",
  soft: "primary",
  ghost: "muted-foreground",
  danger: "destructive",
  success: "success",
  warning: "warning",
};

export interface PressableProps {
  variant?: "sidebar" | "outlined" | "status";
  children?: JSX.Element;
  onPress?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  tooltip?: JSX.Element;
  expanded?: boolean;
  hasPopup?: boolean;
  class?: string;
  testID?: string;
}

/** A styled button wrapper for custom content and composite triggers. */
export function Pressable(props: PressableProps) {
  return (
    <BaseButton
      class={cx(
        props.variant === "sidebar" && "w-full flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-2 hover:bg-sidebar-accent/60",
        props.variant === "outlined" && "w-full flex-row items-center gap-2 rounded-(--radius-md) border border-sidebar-border bg-card px-3 py-2 shadow-card transition-all duration-150 ease-snappy hover:border-primary/35 hover:shadow-raised active:scale-[0.99]",
        props.variant === "status" && "h-7 min-w-0 flex-row items-center gap-2 rounded-(--radius-sm) px-2 transition-colors duration-150 hover:bg-accent active:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring/40",
        props.class,
      )}
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      tooltip={props.tooltip}
      expanded={props.expanded}
      hasPopup={props.hasPopup}
      testID={props.testID}
    >
      {props.children}
    </BaseButton>
  );
}

export interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: string;
  disabled?: boolean;
  /** Shows a rotating indicator in place of the icon and blocks presses. */
  busy?: boolean;
  testID?: string;
}

export function Button(props: ButtonProps) {
  const variant = () => props.variant ?? "secondary";
  return (
    <BaseButton
      class={cx(buttonBase, buttonVariantClass[variant()], buttonSizeClass[props.size ?? "md"])}
      disabled={props.disabled === true || props.busy === true}
      onPress={props.onPress}
      testID={props.testID}
    >
      <If when={props.busy === true}>
        {() => <Spinner size={14} color={buttonIconColor[variant()]} />}
      </If>
      <If when={props.busy === true ? undefined : props.icon}>
        {(icon) => <Icon icon={icon()} size={14} color={buttonIconColor[variant()]} />}
      </If>
      <Label
        variant={props.size === "sm" ? "caption" : "body"}
        tone={buttonTone[variant()]}
        class="font-medium"
      >
        {props.label}
      </Label>
    </BaseButton>
  );
}

/** The bubble an icon-only control shows while the pointer rests on it. */
export function Tip(props: { text: string }): JSX.Element {
  return (
    <View class="rounded-(--radius-sm) border border-border bg-popover px-2 py-1 shadow-raised">
      <Label variant="caption">{props.text}</Label>
    </View>
  );
}

export type IconButtonTone = "default" | "danger" | "primary";
export type IconButtonSize = "sm" | "md";

const iconButtonBase =
  "items-center justify-center transition-all duration-150 ease-snappy " +
  "active:scale-(--press-scale) disabled:scale-100 disabled:opacity-40 " +
  "focus-visible:ring-2 focus-visible:ring-ring/40";

const iconButtonClass: Record<IconButtonTone, Record<IconButtonSize, string>> = {
  default: {
    md: cx(iconButtonBase, "h-7 w-7 rounded-(--radius-md) hover:bg-accent active:bg-accent/70"),
    sm: cx(iconButtonBase, "h-5 w-5 rounded-(--radius-sm) hover:bg-accent active:bg-accent/70"),
  },
  danger: {
    md: cx(
      iconButtonBase,
      "h-7 w-7 rounded-(--radius-md) hover:bg-destructive/10 active:bg-destructive/20",
    ),
    sm: cx(
      iconButtonBase,
      "h-5 w-5 rounded-(--radius-sm) hover:bg-destructive/10 active:bg-destructive/20",
    ),
  },
  primary: {
    md: cx(
      iconButtonBase,
      "h-7 w-7 rounded-(--radius-md) bg-primary shadow-sm hover:bg-primary/90 active:bg-primary/85",
    ),
    sm: cx(
      iconButtonBase,
      "h-5 w-5 rounded-(--radius-sm) bg-primary shadow-sm hover:bg-primary/90 active:bg-primary/85",
    ),
  },
};

export interface IconButtonProps {
  icon: string;
  /** What it does: read by screen readers and shown as its tooltip. */
  label: string;
  onPress: () => void;
  tone?: IconButtonTone;
  /** Its height, default `md`; `sm` fits a compact row. */
  size?: IconButtonSize;
  disabled?: boolean;
  /** Shows a rotating indicator in place of the icon and blocks presses. */
  busy?: boolean;
  testID?: string;
}

const iconButtonColor: Record<IconButtonTone, IconColor> = {
  default: "muted-foreground",
  danger: "destructive",
  primary: "primary-foreground",
};

export function IconButton(props: IconButtonProps) {
  const size = () => props.size ?? "md";
  const tone = () => props.tone ?? "default";
  const color = () => iconButtonColor[tone()];
  return (
    <BaseButton
      class={iconButtonClass[tone()][size()]}
      disabled={props.disabled === true || props.busy === true}
      onPress={props.onPress}
      accessibilityLabel={props.label}
      tooltip={<Tip text={props.label} />}
      hitSlop={size() === "sm" ? 4 : undefined}
      testID={props.testID}
    >
      <If
        when={props.busy === true}
        else={<Icon icon={props.icon} size={size() === "sm" ? 14 : 16} color={color()} />}
      >
        {() => <Spinner size={size() === "sm" ? 12 : 14} color={color()} />}
      </If>
    </BaseButton>
  );
}

const floatingButtonClass =
  "h-10 w-10 items-center justify-center rounded-full border border-border bg-popover shadow-raised " +
  "transition-all duration-200 ease-snappy hover:-translate-y-0.5 hover:border-primary/40 " +
  "active:scale-(--press-scale) active:translate-y-0";

export interface FloatingButtonProps {
  icon: string;
  /** What it does: read by screen readers and shown as its tooltip. */
  label: string;
  onPress: () => void;
  /** Layout classes only, such as where it floats. */
  class?: string;
  testID?: string;
}

/** A round icon button that floats over the content it acts on. */
export function FloatingButton(props: FloatingButtonProps) {
  return (
    <BaseButton
      class={cx(floatingButtonClass, props.class)}
      onPress={props.onPress}
      accessibilityLabel={props.label}
      tooltip={<Tip text={props.label} />}
      testID={props.testID}
    >
      <Icon icon={props.icon} color="foreground" size={18} />
    </BaseButton>
  );
}
