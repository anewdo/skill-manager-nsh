import { computed, Scroll, View, windowSize } from "nsh";
import { Check } from "nsh-icon-lucide";
import { Icon, Label, Popover, Pressable, ProgressBar, Spinner } from "../components/ui";
import { progressPercent } from "../lib/format";
import { operationDetail, operationTitle } from "../lib/operation-text";
import type { AppStore } from "../store";
import { OperationRow } from "./OperationRow";

export function OperationsIndicator(props: { store: AppStore; open: boolean; onOpenChange: (open: boolean) => void }) {
  const text = props.store.text;
  const rows = props.store.downloads.queue;
  const first = computed(() => rows()[0]);
  const percent = computed(() => first()?.cancel_requested ? undefined : progressPercent(first()?.progress ?? null));
  const summary = () => {
    const row = first();
    if (!row) return text("status.ready");
    const progress = percent() === undefined ? operationDetail(text, row) : `${Math.round(percent()!)}%`;
    const title = row.kind === "install" ? `${text("marketplace.card.install")} ${operationTitle(text, row)}` : operationTitle(text, row);
    return `${title} · ${progress}`;
  };
  return (
    <Popover
      open={props.open}
      onOpenChange={props.onOpenChange}
      placement="top"
      align="start"
      offset={8}
      padding="none"
      style={{ width: Math.min(400, windowSize().width - 24), maxHeight: Math.min(480, windowSize().height - 64) }}
      trigger={
        <Pressable variant="status" accessibilityLabel={text("operations.title")} class="max-w-[640px]" testID="operations-indicator">
          <If when={first()} else={<Icon icon={Check} size={13} />}>
            {() => <Spinner size={12} />}
          </If>
          <Label variant="caption" tone="muted" lines={1} class="min-w-0 shrink">{summary()}</Label>
          <If when={percent() !== undefined}>
            {() => <ProgressBar value={percent()} class="w-20 shrink-0" />}
          </If>
          <If when={rows().length > 1}>
            {() => <Label variant="caption" tone="muted">{`+${rows().length - 1}`}</Label>}
          </If>
        </Pressable>
      }
    >
      <View class="px-4 pt-3 pb-2"><Label variant="strong">{text("operations.title")}</Label></View>
      <Scroll style={{ maxHeight: Math.max(80, Math.min(420, windowSize().height - 120)) }}>
        <If when={rows().length === 0}>
          {() => <View class="items-center px-4 py-8"><Label tone="muted">{text("operations.empty")}</Label></View>}
        </If>
        <Each of={rows()} key={(row) => row.id}>
          {(row) => <OperationRow store={props.store} snapshot={row()} />}
        </Each>
      </Scroll>
    </Popover>
  );
}
