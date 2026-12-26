import { View } from "nsh";
import { Tooltip } from "nsh/base";
import { IconButton, Label, ProgressBar, Spinner } from "../components/ui";
import { progressPercent } from "../lib/format";
import { isCancellable, operationDetail, operationTitle } from "../lib/operation-text";
import type { OperationSnapshot } from "../lib/types";
import type { AppStore } from "../store";

export interface OperationRowProps {
  store: AppStore;
  snapshot: OperationSnapshot;
}

/** One operation: what it is, where it is, and the way to cancel or dismiss it. */
export function OperationRow(props: OperationRowProps) {
  const text = props.store.text;
  const failed = () => props.snapshot.state === "failed";
  const detail = () =>
    operationDetail(
      text,
      props.snapshot,
      props.store.downloads.speeds()[props.snapshot.id],
    );
  return (
    <View class="flex-row items-center gap-2 rounded-(--radius-md) py-1.5 pr-2 transition-colors duration-150 hover:bg-accent/60">
      <View
        class="flex-1 gap-1 pl-2"
        tooltip={
          failed() ? (
            <Tooltip
              placement="top"
              align="start"
              offset={4}
              class="w-[344px] rounded-(--radius-md) border border-border bg-popover px-3 py-2 shadow-raised transition-all duration-150 ease-snappy"
              startingClass="translate-y-1 scale-95 opacity-0"
              endingClass="translate-y-1 scale-95 opacity-0"
            >
              <Label variant="caption" tone="danger">
                {detail()}
              </Label>
            </Tooltip>
          ) : undefined
        }
      >
        <View class="flex-row items-baseline gap-1.5">
          <Label variant="strong" lines={1}>
            {operationTitle(text, props.snapshot)}
          </Label>
          <If when={props.snapshot.label?.source}>
            {(source) => (
              <Label variant="caption" tone="muted" lines={1} class="flex-1">
                {source()}
              </Label>
            )}
          </If>
        </View>
        <Label variant="caption" tone={failed() ? "danger" : "muted"} lines={failed() ? 1 : 2}>
          {detail()}
        </Label>
        <If when={props.snapshot.state === "running"}>
          {() => <ProgressBar value={progressPercent(props.snapshot.progress)} />}
        </If>
      </View>
      <If when={failed()}>
        {() => (
          <View class="flex-row items-center gap-1">
            <If when={props.snapshot.kind === "install"}>
              {() => (
                <IconButton
                  icon="refresh"
                  label={text("common.retry")}
                  onPress={() => props.store.retryOperation(props.snapshot.id)}
                  testID="operation-retry"
                />
              )}
            </If>
            <IconButton
              icon="close"
              label={text("operation.dismiss")}
              onPress={() => props.store.downloads.dismiss(props.snapshot.id)}
            />
          </View>
        )}
      </If>
      <If when={isCancellable(props.snapshot)}>
        {() => (
          <IconButton
            icon="close"
            label={text("operation.cancel")}
            onPress={() => props.store.cancelOperation(props.snapshot.id)}
            testID="operation-cancel"
          />
        )}
      </If>
      <If when={props.snapshot.state !== "failed" && props.snapshot.cancel_requested}>
        {() => <Spinner />}
      </If>
    </View>
  );
}
