import { View } from "nsh";
import { X } from "nsh-icon-lucide";
import { IconButton, Label, ListRow, ProgressBar, Spinner } from "../components/ui";
import { progressPercent } from "../lib/format";
import { isCancellable, operationDetail, operationTitle } from "../lib/operation-text";
import type { OperationSnapshot } from "../lib/types";
import type { AppStore } from "../store";

export function OperationRow(props: { store: AppStore; snapshot: OperationSnapshot }) {
  const text = props.store.text;
  return (
    <ListRow plain>
      <View class="min-w-0 flex-1 gap-1">
        <Label variant="strong" lines={1}>{operationTitle(text, props.snapshot)}</Label>
        <If when={props.snapshot.label?.source}>
          {(source) => <Label variant="caption" tone="muted" lines={1}>{source()}</Label>}
        </If>
        <Label variant="caption" tone="muted" lines={2}>
          {operationDetail(text, props.snapshot, props.store.downloads.speeds()[props.snapshot.id])}
        </Label>
        <If when={props.snapshot.state === "running"}>
          {() => <ProgressBar value={progressPercent(props.snapshot.progress)} />}
        </If>
      </View>
      <If when={isCancellable(props.snapshot)}>
        {() => <IconButton icon={X} label={text("common.cancel")} onPress={() => props.store.cancelOperation(props.snapshot.id)} testID="operation-cancel" />}
      </If>
      <If when={props.snapshot.cancel_requested}>{() => <Spinner />}</If>
    </ListRow>
  );
}
