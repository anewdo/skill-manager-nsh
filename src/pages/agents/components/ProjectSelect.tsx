import { computed, Scroll, signal, View } from "nsh";
import { ChevronDown, Folder, Trash } from "nsh-icon-lucide";
import {
  controlTriggerClass,
  cx,
  Icon,
  IconButton,
  Label,
  Popover,
  Pressable,
  Tooltip,
} from "../../../components/ui";
import { pathKey } from "../../../lib/paths";

export interface ProjectSelectOption {
  /** The project root path; also the option's value. */
  path: string;
  /** The folder name shown before its path. */
  name: string;
}

export interface ProjectSelectProps {
  value: string | null;
  options: readonly ProjectSelectOption[];
  placeholder: string;
  emptyLabel: string;
  chooseProjectLabel: string;
  removeLabel: string;
  /** What screen readers call the choice. */
  label: string;
  /** The user picked a remembered project. */
  onSelect: (path: string) => void;
  /** The user opened the folder picker at the list's foot. */
  onChooseProject: () => void;
  /** The user removed a project from the history. */
  onRemove: (path: string) => void;
  /** Layout classes only: its width. */
  class?: string;
  testID?: string;
}

function PathTooltip(props: { path: string }) {
  return (
    <Tooltip placement="top" align="start" offset={4} class="max-w-[420px]">
      <Label variant="caption" selectable>
        {props.path}
      </Label>
    </Tooltip>
  );
}

/** A project folder chosen from the remembered ones, with the folder picker attached below them. */
export function ProjectSelect(props: ProjectSelectProps) {
  const open = signal(false);
  const selectedKey = computed(() => (props.value === null ? null : pathKey(props.value)));
  const selected = computed(() => {
    const key = selectedKey();
    if (key === null) {
      return null;
    }
    return props.options.find((option) => pathKey(option.path) === key) ?? null;
  });
  const choose = () => {
    open.set(false);
    props.onChooseProject();
  };
  const select = (path: string) => {
    open.set(false);
    props.onSelect(path);
  };
  const isSelected = (path: string) => pathKey(path) === selectedKey();

  return (
    <Popover
      open={open()}
      onOpenChange={open.set}
      placement="bottom"
      align="start"
      offset={4}
      margin={8}
      padding="none"
      class="w-[270px] overflow-hidden"
      trigger={
        <Pressable
          class={cx(
            controlTriggerClass,
            "px-2.5 hover:bg-accent/60 active:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40",
            props.class,
          )}
          accessibilityLabel={props.label}
          expanded={open()}
          hasPopup
          tooltip={
            selected() === null ? undefined : <PathTooltip path={selected()!.path} />
          }
          testID={props.testID}
        >
          <Icon icon={Folder} size={14} />
          <If
            when={selected()}
            else={
              <Label variant="body" tone="muted" lines={1} class="min-w-0 flex-1">
                {props.placeholder}
              </Label>
            }
          >
            {(option) => (
              <Label variant="body" lines={1} class="min-w-0 flex-1">
                {option().name}
              </Label>
            )}
          </If>
          <Icon icon={ChevronDown} size={14} />
        </Pressable>
      }
    >
      <Scroll class="max-h-[240px]" contentClass="gap-0.5 p-1">
        <If when={props.options.length === 0}>
          {() => (
            <View class="px-2 py-2">
              <Label variant="caption" tone="muted">
                {props.emptyLabel}
              </Label>
            </View>
          )}
        </If>
        <Each of={props.options} key={(option) => option.path}>
          {(option) => (
            <View
              class={cx(
                "flex-row items-center gap-1 rounded-(--radius-sm) px-2 py-1.5",
                "transition-colors duration-150 ease-snappy",
                isSelected(option().path) ? "bg-accent" : "hover:bg-accent/60",
              )}
            >
              <Pressable
                class="min-w-0 flex-1 flex-row items-center gap-2 focus-visible:ring-2 focus-visible:ring-ring/40"
                onPress={() => select(option().path)}
                accessibilityLabel={option().name}
                tooltip={<PathTooltip path={option().path} />}
                testID={
                  props.testID === undefined
                    ? undefined
                    : `${props.testID}-option-${option().name}`
                }
              >
                <Icon
                  icon={Folder}
                  size={14}
                  color={isSelected(option().path) ? "primary" : "muted-foreground"}
                />
                <Label variant="body" lines={1} class="min-w-0 flex-1">
                  {option().name}
                </Label>
              </Pressable>
              <IconButton
                icon={Trash}
                label={props.removeLabel}
                tone="danger"
                size="sm"
                onPress={() => props.onRemove(option().path)}
                testID={
                  props.testID === undefined
                    ? undefined
                    : `${props.testID}-remove-${option().name}`
                }
              />
            </View>
          )}
        </Each>
      </Scroll>
      <Pressable
        class="h-(--control-h) flex-row items-center gap-2 border-t border-border px-3 transition-colors duration-150 ease-snappy hover:bg-accent active:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring/40"
        onPress={choose}
        accessibilityLabel={props.chooseProjectLabel}
        testID={props.testID === undefined ? undefined : `${props.testID}-choose-project`}
      >
        <Icon icon={Folder} size={14} />
        <Label variant="body">{props.chooseProjectLabel}</Label>
      </Pressable>
    </Popover>
  );
}
