import { View, type Bounds, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { Icon } from "./icon";
import { cx } from "./cx";
import { Label } from "./text";
import { useFeedbackBoundary } from "./floating-feedback";

/** The root of a page: it fills the area beside the sidebar. */
export function Page(props: { children?: JSX.Element }) {
  return <View class="flex-1 bg-background">{props.children}</View>;
}

export function StatusBarFrame(props: { children?: JSX.Element }) {
  return <View class="h-8 shrink-0 flex-row items-center gap-2 border-t border-border/70 bg-sidebar px-2">{props.children}</View>;
}

export interface PageHeaderProps {
  title: string;
  subtitle?: string;
  /** An identity mark before the title, such as a brand or an avatar. */
  leading?: JSX.Element;
  /** Its actions, at the end of the title's row. */
  children?: JSX.Element;
}

export function PageHeader(props: PageHeaderProps) {
  const boundary = useFeedbackBoundary(props.children !== undefined);
  return (
    <View class="flex-row items-center gap-3 px-6 pt-5 pb-3" {...boundary}>
      {props.leading}
      <View class="flex-1 gap-0.5">
        <Label variant="title">{props.title}</Label>
        <If when={props.subtitle}>
          {(subtitle) => (
            <Label variant="caption" tone="muted">
              {subtitle()}
            </Label>
          )}
        </If>
      </View>
      {props.children}
    </View>
  );
}

/** A row of filters and view options under a page's header. */
export function Toolbar(props: { children?: JSX.Element }) {
  const boundary = useFeedbackBoundary();
  return <View class="flex-row items-center gap-3 px-6 pb-3" {...boundary}>{props.children}</View>;
}

/** The messages a page shows above its content; it takes no room while empty. */
export function Notices(props: { children?: JSX.Element }) {
  return <View class="gap-2 px-6">{props.children}</View>;
}

export interface CardProps {
  /** Layout classes only: padding, gaps, `flex-1`. */
  class?: string;
  /** Position and placement, such as a dragged copy's transform and width. */
  style?: StyleProp<ViewStyle>;
  /** Draws it lifted off the surface: a stronger shadow under the same frame. */
  lifted?: boolean;
  /** Marks the slot a dragged card would fill: a dashed outline instead of a card. */
  placeholder?: boolean;
  /** With it the card takes presses and shows it under the pointer. */
  onPress?: () => void;
  /**
   * The card answers the pointer without taking presses itself: it lifts and
   * takes the accent's edge while the pointer is over it, as a card whose
   * inner rows hold the actions does.
   */
  interactive?: boolean;
  /** Its frame changed: its size in the cell it is laid out in. */
  onLayout?: (event: { bounds: Bounds }) => void;
  testID?: string;
  children?: JSX.Element;
}

export function Card(props: CardProps) {
  const live = props.onPress !== undefined || props.interactive === true;
  return (
    <View
      class={cx(
        "rounded-(--radius-lg) border transition-all duration-200 ease-snappy",
        props.placeholder === true
          ? "border-dashed border-primary/40 bg-primary/5"
          : "border-border bg-card shadow-card",
        props.lifted === true ? "shadow-raised" : undefined,
        // Only the pointer's resting place moves a card; presses are left to
        // the controls inside it.
        live ? "hover:-translate-y-0.5 hover:border-primary/35 hover:shadow-raised" : undefined,
        props.class,
      )}
      style={props.style}
      onPress={props.onPress === undefined ? undefined : () => props.onPress?.()}
      onLayout={props.onLayout}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

export interface ListRowProps {
  /** With it the row takes presses and shows it under the pointer. */
  onPress?: () => void;
  /** Inside another box: a row without a card of its own. */
  plain?: boolean;
  /** A flat box in the same frame, without the shadows of a card. */
  flat?: boolean;
  testID?: string;
  children?: JSX.Element;
}

/** One item of a list: a card laying its children out in a row. */
export function ListRow(props: ListRowProps) {
  return (
    <View
      class={cx(
        "flex-row items-center gap-3 transition-all duration-150 ease-snappy",
        props.plain === true
          ? "px-4 py-2.5 hover:bg-accent/60"
          : cx(
              "rounded-(--radius-md) border border-border bg-card px-4 py-2.5 hover:border-primary/35",
              props.flat === true ? undefined : "shadow-card hover:shadow-raised",
            ),
      )}
      onPress={props.onPress === undefined ? undefined : () => props.onPress?.()}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

export interface ListGroupProps {
  testID?: string;
  children?: JSX.Element;
}

/** A plain box around rows that belong together: the flat row frame, with no gap between them. */
export function ListGroup(props: ListGroupProps) {
  return (
    <View
      class="overflow-hidden rounded-(--radius-md) border border-border bg-card"
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

export interface SectionProps {
  icon: string;
  title: string;
  children?: JSX.Element;
}

/** A titled card grouping the rows of one subject. */
export function Section(props: SectionProps) {
  return (
    <Card>
      <View class="flex-row items-center gap-2.5 px-5 pt-4 pb-3">
        <View class="h-7 w-7 items-center justify-center rounded-(--radius-md) bg-primary/10">
          <Icon icon={props.icon} color="primary" size={15} />
        </View>
        <Label variant="strong">{props.title}</Label>
      </View>
      {props.children}
    </Card>
  );
}

export interface SettingRowProps {
  label: string;
  /** A small note under the label explaining what the setting does. */
  hint?: string;
  /** Puts its content under the label instead of at the row's end. */
  stacked?: boolean;
  /** Content at the row's end, after its main content. */
  end?: JSX.Element;
  children?: JSX.Element;
}

/** One line of a section: a setting's name and its control, divided from the rows around it. */
export function SettingRow(props: SettingRowProps) {
  return (
    <View
      class={cx(
        "border-t border-border px-5 py-3",
        props.stacked === true ? "gap-2" : "flex-row items-center gap-4",
      )}
    >
      <View
        class={cx(
          "gap-0.5",
          props.stacked !== true && props.end === undefined ? "flex-1" : undefined,
        )}
      >
        <Label>{props.label}</Label>
        <If when={props.hint}>
          {(hint) => (
            <Label variant="caption" tone="muted">
              {hint()}
            </Label>
          )}
        </If>
      </View>
      {props.children}
      {props.end}
    </View>
  );
}

export interface FieldProps {
  label: string;
  /** Its label is above the content instead of before it. */
  stacked?: boolean;
  children?: JSX.Element;
}

/** A labelled value or control: a line of a detail list. */
export function Field(props: FieldProps) {
  return (
    <View class={props.stacked === true ? "gap-1.5" : "flex-row items-center gap-3"}>
      <Label tone="muted" class={props.stacked === true ? undefined : "w-28"}>
        {props.label}
      </Label>
      {props.children}
    </View>
  );
}
