import { Scroll } from "nsh";
import {
  Banner,
  Button,
  Card,
  Label,
  LoadingState,
  Markdown,
  Modal,
} from "../../../components/ui";
import { skillBody } from "../../../lib/format";
import type { AppStore } from "../../../store";
import type { AgentsController } from "../controller";

/** The SKILL.md of a directory entry the user explicitly opened for preview. */
export function AgentPreviewModal(props: { store: AppStore; controller: AgentsController }) {
  const text = props.store.text;
  const c = props.controller;
  return (
    <Modal
      open={c.previewOpen()}
      size="lg"
      title={
        c.previewEntry()?.display_name ??
        c.previewEntry()?.name ??
        text("marketplace.preview.title")
      }
      subtitle={c.preview()?.path ?? c.previewEntry()?.path}
      closeLabel={text("common.close")}
      onClose={c.closePreview}
      onClosed={c.previewClosed}
    >
      <If when={c.previewLoading()}>
        {() => <LoadingState label={text("common.loading")} />}
      </If>
      <If when={c.previewError()}>
        {(error) => (
          <Banner tone="danger" message={props.store.errorText(error())}>
            <Button
              label={text("common.retry")}
              variant="ghost"
              size="sm"
              onPress={c.retryPreview}
              testID="agents-preview-retry"
            />
          </Banner>
        )}
      </If>
      <If when={c.preview()}>
        {(result) => (
          <Scroll class="max-h-[480px]" contentClass="gap-3">
            <If when={result().description}>
              {(description) => <Label tone="muted">{description()}</Label>}
            </If>
            <Card class="p-4">
              <Markdown source={skillBody(result().skill_md)} />
            </Card>
          </Scroll>
        )}
      </If>
    </Modal>
  );
}
