import { Banner, Button } from "./ui";
import type { AppStore } from "../store";

export function PresetRefreshNotice(props: { store: AppStore; failed: boolean }) {
  return (
    <If when={props.failed}>
      {() => (
        <Banner tone="danger" message={props.store.text("presets.refreshFailed")}>
          <Button
            label={props.store.text("common.retry")}
            variant="ghost"
            size="sm"
            onPress={() => void props.store.refreshPresets()}
          />
        </Banner>
      )}
    </If>
  );
}
