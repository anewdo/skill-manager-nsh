import { View, token, type JSX } from "nsh";
import { Progress } from "nsh/base";
import { CircleAlert, CircleCheck, Info, TriangleAlert } from "nsh-icon-lucide";
import { Icon, type IconColor } from "./icon";
import { cx } from "./cx";
import { Label, type LabelTone } from "./text";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

export interface SpinnerProps {
  /** Its diameter in points, default 14. */
  size?: number;
  /** The theme token tinting it, default `muted-foreground`. */
  color?: IconColor;
}

/** A continuously rotating arc for work whose extent is unknown. */
export function Spinner(props: SpinnerProps) {
  const size = props.size ?? 14;
  return (
    <View
      class="animate-spin motion-reduce:animate-none"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        borderWidth: Math.max(1.5, size / 9),
        borderColor: token(props.color ?? "muted-foreground"),
        borderTopColor: "transparent",
        borderRightColor: "transparent",
        transformOrigin: "center",
        flexShrink: 0,
      }}
    />
  );
}

/** A block standing in for content that has not arrived yet. */
export function Skeleton(props: { class?: string }) {
  return (
    <View
      class={cx("animate-pulse rounded-(--radius-sm) bg-muted motion-reduce:animate-none", props.class)}
    />
  );
}

/** The placeholders of a grid of cards: as many per row as the grid has columns. */
export function SkeletonCards(props: { columns: number; rows?: number }) {
  const columns = Math.max(1, props.columns);
  const rows = Array.from({ length: props.rows ?? 2 }, (_, index) =>
    Array.from({ length: columns }, (_, column) => index * columns + column),
  );
  return (
    <View class="flex-1 gap-3 px-6 pb-6">
      <Each of={rows}>
        {(row) => (
          <View class="flex-row gap-3">
            <Each of={row()}>
              {() => (
                <View class="min-h-[104px] flex-1 gap-3 rounded-(--radius-lg) border border-border bg-card p-4">
                  <View class="flex-row items-center gap-2.5">
                    <Skeleton class="h-8 w-8 rounded-full" />
                    <View class="flex-1 gap-1.5">
                      <Skeleton class="h-3 w-2/5" />
                      <Skeleton class="h-2.5 w-3/5" />
                    </View>
                  </View>
                  <View class="flex-1" />
                  <View class="flex-row items-center gap-2">
                    <Skeleton class="h-3 w-12" />
                    <View class="flex-1" />
                    <Skeleton class="h-7 w-16 rounded-(--radius-md)" />
                    <Skeleton class="h-7 w-16 rounded-(--radius-md)" />
                  </View>
                </View>
              )}
            </Each>
          </View>
        )}
      </Each>
    </View>
  );
}

/** The placeholders of a list of rows. */
export function SkeletonRows(props: { count?: number }) {
  const count = props.count ?? 6;
  return (
    <View class="flex-1 gap-2 px-6 pb-6">
      <Each of={Array.from({ length: count }, (_, index) => index)}>
        {() => (
          <View class="flex-row items-center gap-3 rounded-(--radius-md) border border-border bg-card px-4 py-2.5">
            <Skeleton class="h-4 w-4" />
            <View class="flex-1 gap-1.5">
              <Skeleton class="h-3 w-1/4" />
              <Skeleton class="h-2.5 w-2/5" />
            </View>
            <Skeleton class="h-7 w-7 rounded-(--radius-md)" />
            <Skeleton class="h-7 w-7 rounded-(--radius-md)" />
          </View>
        )}
      </Each>
    </View>
  );
}
const toneIcon: Record<Tone, string> = {
  neutral: Info,
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  danger: CircleAlert,
};

const toneIconColor: Record<Tone, IconColor> = {
  neutral: "muted-foreground",
  info: "info",
  success: "success",
  warning: "warning",
  danger: "destructive",
};

const toneLabel: Record<Tone, LabelTone> = {
  neutral: "muted",
  info: "info",
  success: "success",
  warning: "warning",
  danger: "danger",
};

const bannerClass: Record<Tone, string> = {
  neutral: "border-border bg-muted",
  info: "border-info/25 bg-info/10",
  success: "border-success/25 bg-success/10",
  warning: "border-warning/25 bg-warning/10",
  danger: "border-destructive/25 bg-destructive/10",
};

const bannerIconClass: Record<Tone, string> = {
  neutral: "bg-muted-foreground/12",
  info: "bg-info/15",
  success: "bg-success/15",
  warning: "bg-warning/15",
  danger: "bg-destructive/15",
};

export interface BannerProps {
  tone: Tone;
  message: string;
  testID?: string;
  /** Its action, a small button, after the message. */
  children?: JSX.Element;
}

/** A message that stays in the page until its cause is gone. */
export function Banner(props: BannerProps) {
  return (
    <View
      class={cx(
        "flex-row items-center gap-2.5 rounded-(--radius-md) border px-3 py-2",
        bannerClass[props.tone],
      )}
      testID={props.testID}
    >
      <View
        class={cx(
          "h-6 w-6 items-center justify-center rounded-full",
          bannerIconClass[props.tone],
        )}
      >
        <Icon icon={toneIcon[props.tone]} color={toneIconColor[props.tone]} size={14} />
      </View>
      <Label class="flex-1">{props.message}</Label>
      {props.children}
    </View>
  );
}

const badgeClass: Record<Tone, string> = {
  neutral: "border-border bg-secondary",
  info: "border-info/20 bg-info/10",
  success: "border-success/20 bg-success/10",
  warning: "border-warning/20 bg-warning/10",
  danger: "border-destructive/20 bg-destructive/10",
};

const badgeDotClass: Record<Tone, string> = {
  neutral: "bg-muted-foreground",
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
};

export interface BadgeProps {
  label: string;
  tone?: Tone;
  /** Shows a dot of the tone before the label, for a state that is read at a glance. */
  dot?: boolean;
}

export function Badge(props: BadgeProps) {
  return (
    <View
      class={cx(
        "flex-row items-center gap-1.5 rounded-full border px-2 py-0.5",
        badgeClass[props.tone ?? "neutral"],
      )}
    >
      <If when={props.dot === true}>
        {() => (
          <View
            class={cx(
              "h-1.5 w-1.5 rounded-full",
              badgeDotClass[props.tone ?? "neutral"],
            )}
          />
        )}
      </If>
      <Label variant="caption" tone={toneLabel[props.tone ?? "neutral"]}>
        {props.label}
      </Label>
    </View>
  );
}

export interface EmptyStateProps {
  icon: string;
  title: string;
  hint?: string;
  /** Its action, below the texts. */
  children?: JSX.Element;
}

/** What a list shows in place of its rows while it has none. */
export function EmptyState(props: EmptyStateProps) {
  return (
    <View class="flex-1 items-center justify-center gap-4 p-12">
      <View class="h-14 w-14 items-center justify-center rounded-2xl border border-border bg-card shadow-card">
        <View class="h-10 w-10 items-center justify-center rounded-xl bg-primary/10">
          <Icon icon={props.icon} size={20} color="primary" />
        </View>
      </View>
      <View class="items-center gap-1">
        <Label variant="heading">{props.title}</Label>
        <If when={props.hint}>
          {(hint) => (
            <Label tone="muted" class="text-center">
              {hint()}
            </Label>
          )}
        </If>
      </View>
      {props.children}
    </View>
  );
}

/** A spinner and a line of text filling the space a list will take. */
export function LoadingState(props: { label: string }) {
  return (
    <View class="flex-1 flex-row items-center justify-center gap-2 p-12">
      <Spinner />
      <Label tone="muted">{props.label}</Label>
    </View>
  );
}

export interface ProgressBarProps {
  /** How far the work is, from 0 to 100; left out while its extent is unknown. */
  value?: number;
  class?: string;
}

export function ProgressBar(props: ProgressBarProps) {
  return (
    <Progress
      class={props.class}
      value={props.value}
      indeterminate={props.value === undefined}
      trackClass="h-1 overflow-hidden rounded-full bg-muted"
      indicatorClass={
        props.value === undefined
          ? "h-1 w-1/3 rounded-full bg-primary animate-pulse"
          : "h-1 rounded-full bg-primary transition-all duration-200 ease-snappy"
      }
    />
  );
}
