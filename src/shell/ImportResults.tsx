import { computed, List, View, windowSize } from "nsh";
import { Badge, Button, Label, ListRow } from "../components/ui";
import type { LocalImportItem } from "../lib/types";
import type { AppStore } from "../store";

export function ImportResults(props: {
  store: AppStore;
  items: readonly LocalImportItem[];
  onOpenLibrary: (id: string) => void;
}) {
  const text = props.store.text;
  const installedIds = computed(() => new Set(props.store.skills().map((skill) => skill.id)));
  return (
    <List<LocalImportItem>
      each={props.items}
      keyExtractor={(item) => item.candidate_id}
      estimatedItemSize={128}
      contentClass="gap-2"
      style={{
        height: Math.max(96, Math.min(360, windowSize().height - 300, props.items.length * 160)),
      }}
      testID="notification-import-results"
    >
      {(item) => (
        <ListRow>
          <View class="min-w-0 flex-1 gap-1">
            <View class="flex-row flex-wrap items-center gap-2">
              <Label variant="strong" selectable>{item().name}</Label>
              <Badge
                label={text(`import.local.status.${item().status}`)}
                tone={item().status === "failed" ? "danger"
                  : item().status === "cancelled" ? "neutral"
                    : (item().copy_failures?.length ?? 0) > 0 ? "warning" : "success"}
              />
            </View>
            <Label variant="caption" tone="muted" selectable>{item().path || "/"}</Label>
            <If when={item().skill?.displayName !== item().name ? item().skill?.displayName : null}>
              {(name) => <Label variant="caption" selectable>{`→ ${name()}`}</Label>}
            </If>
            <If when={item().unmanaged_copy}>
              {(copy) => (
                <Label variant="caption" tone="warning" selectable>
                  {text("install.unmanagedCopy", {
                    copy: copy(),
                    installed: item().skill?.rootRelpath ?? "",
                  })}
                </Label>
              )}
            </If>
            <If when={(item().copy_failures?.length ?? 0) > 0}>
              {() => (
                <View class="gap-1">
                  <Label variant="caption" tone="warning">
                    {text("notification.copyFailures", { count: item().copy_failures?.length ?? 0 })}
                  </Label>
                  <Each of={item().copy_failures ?? []}>
                    {(failure) => <Label variant="caption" tone="warning" selectable>{failure().path}</Label>}
                  </Each>
                </View>
              )}
            </If>
            <If when={item().status === "cancelled" ? null : item().error}>
              {(error) => (
                <Label variant="caption" tone="danger" selectable>
                  {props.store.errorText(error())}
                </Label>
              )}
            </If>
          </View>
          <If when={item().skill && installedIds().has(item().skill!.id) ? item().skill!.id : null}>
            {(id) => (
              <Button
                label={text("nav.library")}
                size="sm"
                variant="ghost"
                onPress={() => props.onOpenLibrary(id())}
              />
            )}
          </If>
        </ListRow>
      )}
    </List>
  );
}
