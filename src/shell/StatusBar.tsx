import { computed, List, signal, View, windowSize } from "nsh";
import { Bell, CircleAlert, Info, TriangleAlert, X } from "nsh-icon-lucide";
import {
  Badge,
  Button,
  Icon,
  IconButton,
  Label,
  ListRow,
  Modal,
  Popover,
  Pressable,
  StatusBarFrame,
} from "../components/ui";
import type { AppStore } from "../store";
import type { AppNotification } from "../store/notifications";
import { OperationsIndicator } from "./OperationsIndicator";
import { ImportResults } from "./ImportResults";

function notificationTime(createdAt: number): string {
  const date = new Date(createdAt);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

export function StatusBar(props: { store: AppStore; onOpenLibrary: (id: string) => void }) {
  const store = props.store;
  const text = store.text;
  const open = signal<"tasks" | "notifications" | null>(null);
  const detail = signal<AppNotification | null>(null);
  const detailOpen = signal(false);
  const hasError = computed(() =>
    store.notifications().some((entry) => entry.tone === "error"));
  const count = () => store.notifications().length > 99
    ? "99+" : String(store.notifications().length);
  const showDetail = (entry: AppNotification) => {
    open.set(null);
    detail.set(entry);
    detailOpen.set(true);
  };
  return (
    <StatusBarFrame>
      <View class="min-w-0 flex-1">
        <OperationsIndicator
          store={store}
          open={open() === "tasks"}
          onOpenChange={(next) => {
            if (next) open.set("tasks");
            else if (open() === "tasks") open.set(null);
          }}
        />
      </View>
      <If when={store.startupUpdateProgress()}>
        {(progress) => (
          <Label variant="caption" tone="muted" testID="startup-check-progress">
            {text("status.checkingUpdates", progress())}
          </Label>
        )}
      </If>
      <Popover
        open={open() === "notifications"}
        onOpenChange={(next) => {
          if (next) open.set("notifications");
          else if (open() === "notifications") open.set(null);
        }}
        placement="top"
        align="end"
        offset={8}
        padding="none"
        style={{
          width: Math.min(400, windowSize().width - 24),
          maxHeight: Math.min(480, windowSize().height - 64),
        }}
        trigger={
          <Pressable
            variant="status"
            accessibilityLabel={`${text("notification.title")} (${count()})`}
            testID="notifications-indicator"
          >
            <Icon icon={Bell} size={14} color={hasError() ? "destructive" : "muted-foreground"} />
            <If when={store.notifications().length > 0}>
              {() => <Badge label={count()} tone={hasError() ? "danger" : "neutral"} />}
            </If>
          </Pressable>
        }
      >
        <View class="flex-row items-center justify-between gap-2 px-4 py-2">
          <Label variant="strong">{text("notification.title")}</Label>
          <If when={store.notifications().length > 0}>
            {() => (
              <Button
                label={text("notification.clearAll")}
                variant="ghost"
                size="sm"
                onPress={store.clearNotifications}
                testID="notifications-clear"
              />
            )}
          </If>
        </View>
        <If when={store.notifications().length === 0}>
          {() => (
            <View class="items-center gap-3 px-4 py-8">
              <Icon icon={Bell} size={24} />
              <Label tone="muted">{text("notification.empty")}</Label>
            </View>
          )}
        </If>
        <If when={store.notifications().length > 0}>
          {() => (
            <List<AppNotification>
              each={store.notifications()}
              keyExtractor={(entry) => entry.id}
              estimatedItemSize={116}
              style={{
                height: Math.min(420, Math.max(80, windowSize().height - 120), store.notifications().length * 142),
              }}
              testID="notifications-list"
            >
              {(entry) => (
                <ListRow plain>
                  <View class="min-w-0 flex-1 gap-2">
                    <View class="flex-row items-start gap-2">
                      <View class="pt-0.5">
                        <Icon
                          icon={entry().tone === "error" ? CircleAlert
                            : entry().tone === "warning" ? TriangleAlert : Info}
                          color={entry().tone === "error" ? "destructive"
                            : entry().tone === "warning" ? "warning" : "info"}
                          size={15}
                        />
                      </View>
                      <View class="min-w-0 flex-1 gap-1">
                        <Label variant="strong">{entry().title}</Label>
                        <Label variant="caption" tone="muted">{entry().message}</Label>
                      </View>
                      <IconButton
                        icon={X}
                        size="sm"
                        label={text("notification.dismiss")}
                        onPress={() => store.dismissNotification(entry().id)}
                        testID="notification-dismiss"
                      />
                    </View>
                    <View class="flex-row items-center justify-between gap-2 pl-6">
                      <Label variant="caption" tone="muted">{notificationTime(entry().createdAt)}</Label>
                      <View class="flex-row items-center gap-1">
                        <If
                          when={(entry().importItems?.length ?? 0) > 0 || (entry().details?.length ?? 0) > 0}
                          else={
                            <If when={entry().retry}>
                              {(retry) => (
                                <Button
                                  label={text("common.retry")}
                                  size="sm"
                                  busy={store.retryingNotifications().has(entry().id)}
                                  onPress={() => retry()()}
                                  testID="notification-retry"
                                />
                              )}
                            </If>
                          }
                        >
                          {() => (
                            <Button
                              label={text("notification.details")}
                              variant="ghost"
                              size="sm"
                              onPress={() => showDetail(entry())}
                            />
                          )}
                        </If>
                      </View>
                    </View>
                  </View>
                </ListRow>
              )}
            </List>
          )}
        </If>
      </Popover>
      <If when={detail()}>
        {(entry) => (
          <Modal
            open={detailOpen()}
            title={entry().title}
            size={(entry().importItems?.length ?? 0) > 0 ? "lg" : "md"}
            closeLabel={text("common.close")}
            onClose={() => detailOpen.set(false)}
            onClosed={() => detail.set(null)}
          >
            <Label>{entry().message}</Label>
            <If
              when={(entry().importItems?.length ?? 0) > 0}
              else={
                <List<string>
                  each={entry().details ?? []}
                  estimatedItemSize={56}
                  contentClass="gap-4"
                  style={{
                    height: Math.max(48, Math.min(400, windowSize().height - 300, (entry().details?.length ?? 0) * 64)),
                  }}
                  testID="notification-details"
                >
                  {(line) => <Label selectable>{line()}</Label>}
                </List>
              }
            >
              {() => (
                <ImportResults
                  store={store}
                  items={entry().importItems ?? []}
                  onOpenLibrary={(id) => {
                    detailOpen.set(false);
                    props.onOpenLibrary(id);
                  }}
                />
              )}
            </If>
            <Label variant="caption" tone="muted">{notificationTime(entry().createdAt)}</Label>
          </Modal>
        )}
      </If>
    </StatusBarFrame>
  );
}
