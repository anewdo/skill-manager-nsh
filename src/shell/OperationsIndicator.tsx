import { computed, linkedSignal, Scroll, View } from "nsh";
import { TriangleAlert } from "nsh-icon-lucide";
import { Button, Icon, Label, Popover, Pressable, Spinner } from "../components/ui";
import type { OperationSnapshot } from "../lib/types";
import type { AppStore } from "../store";
import { OperationRow } from "./OperationRow";

/**
 * The app-wide view of work in progress, at the foot of the sidebar: every
 * running, queued and undismissed failed operation, including deployment and
 * Preset writes running concurrently under fine-grained folder locks. It shows
 * only while there is something to show.
 */
export function OperationsIndicator(props: { store: AppStore }) {
  const text = props.store.text;
  const rows = computed<OperationSnapshot[]>(() => props.store.downloads.queue());
  const running = computed(() => rows().some((row) => row.state !== "failed"));
  const hasFailed = computed(() => rows().some((row) => row.state === "failed"));
  const hasRows = computed(() => rows().length > 0);
  // Resets closed whenever the queue empties or starts again; while it holds rows its own presses own it.
  const open = linkedSignal<boolean>(() => {
    hasRows();
    return false;
  });

  return (
    <If when={rows().length > 0}>
      {() => (
        <Popover
          open={open()}
          onOpenChange={open.set}
          placement="top"
          align="start"
          offset={8}
          variant="raised"
          padding="md"
          class="w-[360px] gap-1"
          trigger={
            <Pressable
              variant="outlined"
              accessibilityLabel={text("operations.title")}
              testID="operations-indicator"
            >
              <If when={running()} else={<Icon icon={TriangleAlert} color="destructive" />}>
                {() => <Spinner />}
              </If>
              <Label class="flex-1">{text("operations.title")}</Label>
              <View class="rounded-full bg-primary/10 px-1.5 py-0.5">
                <Label variant="caption" tone="primary">
                  {String(rows().length)}
                </Label>
              </View>
            </Pressable>
          }
        >
          <View class="flex-row items-center justify-between px-2 py-1">
            <Label variant="strong">{text("operations.title")}</Label>
            <If when={hasFailed()}>
              {() => (
                <Button
                  label={text("operations.clearFailed")}
                  variant="ghost"
                  size="sm"
                  onPress={() => props.store.downloads.clearFailed()}
                />
              )}
            </If>
          </View>
          <Scroll class="max-h-[320px]">
            <Each of={rows()} key={(row) => row.id}>
              {(row) => <OperationRow store={props.store} snapshot={row()} />}
            </Each>
          </Scroll>
        </Popover>
      )}
    </If>
  );
}
