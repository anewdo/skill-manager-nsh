import { View, type JSX } from "nsh";
import {
  Checkbox as BaseCheckbox,
  Input,
  Select,
  Switch as BaseSwitch,
  Tab,
  Tabs,
} from "nsh/base";
import { Check, ChevronDown, Minus, X } from "nsh-icon-lucide";
import { Icon } from "./icon";
import { cx } from "./cx";
import { IconButton } from "./button";
import { Label } from "./text";
import { useFeedbackBoundary } from "./floating-feedback";

/** Shared box and interaction classes for input and dropdown triggers. */
export const controlTriggerClass =
  "h-(--control-h) min-w-0 flex-row items-center gap-2 rounded-(--radius-md) border border-input bg-card " +
  "transition-colors duration-150 ease-snappy hover:border-muted-foreground/40";

export interface TextFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  onSubmit?: () => void;
  onBlur?: () => void;
  /** An icon before the text, as a search field has. */
  icon?: string;
  /** With it, a button that empties the field shows while it has text. */
  clearLabel?: string;
  /** Layout classes only: its width or `flex-1`. */
  class?: string;
  testID?: string;
}

export function TextField(props: TextFieldProps) {
  return (
    <View
      class={cx(
        controlTriggerClass,
        "pl-2.5 pr-1",
        "focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20",
        props.class,
      )}
    >
      <If when={props.icon}>{(icon) => <Icon icon={icon()} size={14} />}</If>
      <Input
        class="flex-1 text-sm text-foreground placeholder:text-muted-foreground"
        value={props.value}
        placeholder={props.placeholder}
        submitBehavior="submit"
        onChange={(event) => props.onChange(event.value)}
        onSubmit={() => props.onSubmit?.()}
        onBlur={() => props.onBlur?.()}
        testID={props.testID}
      />
      <If when={props.clearLabel !== undefined && props.value !== ""}>
        {() => (
          <IconButton
            icon={X}
            label={props.clearLabel ?? ""}
            size="sm"
            onPress={() => props.onChange("")}
          />
        )}
      </If>
    </View>
  );
}

export interface SelectOption<T extends string> {
  value: T;
  label: string;
}

export interface SelectFieldProps<T extends string> {
  options: readonly SelectOption<T>[];
  value: T;
  /** What screen readers call the choice. */
  label: string;
  /** Layout classes only: its width or `flex-1`. */
  class?: string;
  testID?: string;
  onChange: (value: T) => void;
}

/** One value chosen from a list, shown in a dropdown at its trigger. */
export function SelectField<T extends string>(props: SelectFieldProps<T>) {
  const selected = () => props.options.find((option) => option.value === props.value);
  return (
    <Select
      items={props.options.map((option) => ({ value: option.value, title: option.label }))}
      value={props.value}
      onChange={({ value }) => props.onChange(value as T)}
      accessibilityLabel={props.label}
      offset={4}
      popupClass="rounded-(--radius-md) border border-border bg-popover p-1 shadow-overlay"
      itemClass="rounded-(--radius-sm) px-2 py-1.5 text-sm text-foreground focus:bg-accent focus:text-accent-foreground"
      trigger={
        <View
          class={cx(controlTriggerClass, "justify-between px-2.5", props.class)}
        >
          <Label variant="body" lines={1} class="flex-1">
            {selected()?.label ?? ""}
          </Label>
          <Icon icon={ChevronDown} size={14} />
        </View>
      }
      testID={props.testID}
    />
  );
}

export type SegmentedSize = "sm" | "md";

export interface SegmentedProps<T extends string> {
  options: readonly T[];
  value: T;
  /** The text of an option; read again when what it reads changes. */
  label: (option: T) => string;
  /** An optional visual before each option's label. */
  leading?: (option: T) => JSX.Element;
  tooltip?: (option: T) => JSX.Element;
  /** The user picked another option than `value`. */
  onChange: (option: T) => void;
  /** Its size, default `sm`; `md` matches the height of toolbar controls. */
  size?: SegmentedSize;
  disabled?: boolean;
  /** Allows options to continue on another row when space is limited. */
  wrap?: boolean;
  /** Each option's test id is this, a dash and the option. */
  testID?: string;
}

const segmentedTabSizeClass: Record<SegmentedSize, string> = {
  sm: "px-2.5 py-1",
  md: "h-(--control-h) px-3.5",
};

/**
 * A row of exclusive options, one of them selected. The raised segment is
 * the list's own indicator: it springs from the option left to the one
 * picked, so the selection travels instead of blinking on.
 */
export function Segmented<T extends string>(props: SegmentedProps<T>) {
  const size = () => props.size ?? "sm";
  return (
    <Tabs
      class={cx(
        "flex-row rounded-(--radius-md) bg-muted p-0.5",
        props.wrap === true ? "flex-wrap gap-0.5" : undefined,
        props.disabled === true ? "opacity-50" : undefined,
      )}
      indicatorClass={props.wrap === true ? undefined : "inset-y-0.5 rounded-(--radius-sm) bg-card shadow-pill"}
    >
      <Each of={props.options}>
        {(option) => (
          <Tab
            selected={option() === props.value}
            tooltip={props.tooltip?.(option())}
            onPress={() => {
              if (props.disabled === true) {
                return;
              }
              if (option() !== props.value) {
                props.onChange(option());
              }
            }}
            class={cx(
              "group flex-row items-center justify-center gap-1.5 rounded-(--radius-sm) transition-colors duration-150 ease-snappy hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40",
              props.wrap === true ? "selected:bg-card selected:shadow-pill" : undefined,
              segmentedTabSizeClass[size()],
            )}
            testID={props.testID === undefined ? undefined : `${props.testID}-${option()}`}
          >
            {props.leading?.(option())}
            <Label
              variant={size() === "md" ? "body" : "caption"}
              tone="muted"
              class="transition-colors duration-150 group-selected:font-medium group-selected:text-foreground"
            >
              {props.label(option())}
            </Label>
          </Tab>
        )}
      </Each>
    </Tabs>
  );
}

export interface PageTabsProps<T extends string> {
  options: readonly T[];
  value: T;
  /** The text of a tab; read again when what it reads changes. */
  label: (option: T) => string;
  /** The icon at the start of a tab. */
  icon: (option: T) => string;
  /** The user picked another tab than `value`. */
  onChange: (option: T) => void;
  /** Layout classes for the tab bar. */
  class?: string;
  /** Each tab's test id is this, a dash and the option. */
  testID?: string;
}

/**
 * The tabs that switch a page's sections. The underline is the list's own
 * indicator, so it slides from the tab left to the one picked.
 */
export function PageTabs<T extends string>(props: PageTabsProps<T>) {
  const boundary = useFeedbackBoundary();
  return (
    <Tabs
      class={cx("flex-row gap-6 border-b border-border px-6", props.class)}
      {...boundary}
      indicatorClass="bottom-0 h-0.5 rounded-full bg-primary"
    >
      <Each of={props.options}>
        {(option) => (
          <Tab
            selected={option() === props.value}
            onPress={() => {
              if (option() !== props.value) {
                props.onChange(option());
              }
            }}
            class="group flex-col items-center gap-2 px-2 pt-2 pb-2.5"
            testID={props.testID === undefined ? undefined : `${props.testID}-${option()}`}
          >
            <View class="flex-row items-center gap-2">
              <Icon
                icon={props.icon(option())}
                size={18}
                color={option() === props.value ? "primary" : "muted-foreground"}
              />
              <Label
                variant="heading"
                tone="muted"
                class="transition-colors duration-150 group-hover:text-foreground group-selected:text-foreground"
              >
                {props.label(option())}
              </Label>
            </View>
          </Tab>
        )}
      </Each>
    </Tabs>
  );
}

export interface CheckboxProps {
  checked: boolean;
  /** Neither checked nor unchecked: a "select all" over a partial selection. */
  indeterminate?: boolean;
  disabled?: boolean;
  /** What it selects, for screen readers. */
  label: string;
  onChange: (checked: boolean) => void;
  testID?: string;
}

export function Checkbox(props: CheckboxProps) {
  return (
    <BaseCheckbox
      checked={props.checked}
      indeterminate={props.indeterminate === true}
      disabled={props.disabled === true}
      onChange={(event) => props.onChange(event.checked)}
      hitSlop={6}
      indicatorClass="h-4 w-4 items-center justify-center rounded-(--radius-sm) border border-input bg-card transition-all duration-150 ease-snappy hover:border-primary/60 active:scale-90 checked:border-primary checked:bg-primary indeterminate:border-primary indeterminate:bg-primary disabled:opacity-50"
      indicator={
        <If when={props.checked || props.indeterminate === true}>
          {() => (
            <Icon
              icon={props.checked ? Check : Minus}
              size={12}
              color="primary-foreground"
            />
          )}
        </If>
      }
      accessibilityLabel={props.label}
      testID={props.testID}
    />
  );
}

export interface SwitchProps {
  checked: boolean;
  disabled?: boolean;
  /** Its size, default `md`; `sm` fits a compact row. */
  size?: "sm" | "md";
  /** What it turns on, for screen readers. */
  label: string;
  onChange: (checked: boolean) => void;
  testID?: string;
}

const switchTrackClass: Record<"sm" | "md", string> = {
  md: "h-6 w-11 px-0.5",
  sm: "h-5 w-9 px-0.5",
};

const switchThumbClass: Record<"sm" | "md", string> = {
  md: "h-5 w-5 checked:translate-x-4.5",
  sm: "h-4 w-4 checked:translate-x-4",
};

export function Switch(props: SwitchProps) {
  const size = props.size ?? "md";
  return (
    <BaseSwitch
      checked={props.checked}
      disabled={props.disabled === true}
      onChange={(event) => props.onChange(event.checked)}
      hitSlop={6}
      trackClass={cx(
        "justify-center rounded-full border border-input bg-secondary transition-colors duration-150 ease-snappy",
        "checked:border-primary checked:bg-primary disabled:opacity-50",
        switchTrackClass[size],
      )}
      thumbClass={cx(
        // The thumb stretches toward the side it is going while held, and
        // settles on a spring once the switch flips.
        "origin-left rounded-full border border-input bg-card shadow-pill",
        "transition-transform duration-200 ease-spring-[420,28]",
        "active:scale-x-125 checked:origin-right",
        switchThumbClass[size],
      )}
      accessibilityLabel={props.label}
      testID={props.testID}
    />
  );
}
