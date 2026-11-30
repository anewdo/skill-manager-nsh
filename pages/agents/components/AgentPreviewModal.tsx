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
        text("agents.preview.title")
      }
      subtitle={c.preview()?.path ?? c.previewEntry()?.path}
      closeLabel={text("common.close")}
      onClose={c.closePreview}
      onClosed={c.previewClosed}
      footer={
        <Button
          label={text("common.close")}
          variant="ghost"
          onPress={c.closePreview}
          testID="agents-preview-close"
        />
      }
    >
      <If when={c.previewLoading()}>
        {() => <LoadingState label={text("agents.preview.loading")} />}
      </If>
      <If when={c.previewError()}>
        {(error) => (
          <Banner
            tone="danger"
            message={`${text("agents.preview.error")}: ${props.store.errorText(error())}`}
          >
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
            <Label tone="muted">
              {result().description || text("agents.preview.noDescription")}
            </Label>
            <Card class="p-4">
              <Markdown source={skillBody(result().skill_md)} />
            </Card>
          </Scroll>
        )}
      </If>
    </Modal>
  );
}
