import { Scroll, View } from "nsh";
import { Link } from "nsh-icon-lucide";
import { Banner, Button, Card, Label, LoadingState, Markdown, Modal } from "../../../components/ui";
import { skillBody } from "../../../lib/format";
import type { AppStore } from "../../../store";
import type { MarketplaceController } from "../controller";
import { InstallButton } from "./MarketCard";

/** 用户显式请求的 Skill 预览。 */
export function PreviewModal(props: { store: AppStore; controller: MarketplaceController }) {
  const text = props.store.text;
  const c = props.controller;
  return (
    <Modal
      open={c.previewOpen()}
      size="lg"
      title={c.previewEntry()?.name ?? text("marketplace.preview.title")}
      subtitle={c.previewEntry()?.source}
      closeLabel={text("common.close")}
      onClose={c.closePreview}
      onClosed={c.previewClosed}
      footer={
        <If when={c.previewEntry()}>
          {(entry) => (
            <View class="flex-1 flex-row items-center gap-2">
              <If when={c.previewUrl()}>
                {() => (
                  <Button
                    label={text("marketplace.preview.openOriginal")}
                    icon={Link}
                    variant="ghost"
                    onPress={() => void c.openMarketplaceDetail()}
                    testID="market-preview-original"
                  />
                )}
              </If>
              <View class="flex-1" />
              <InstallButton
                status={c.status(entry())}
                text={text}
                onPress={() => {
                  c.install(entry(), c.preview() ?? undefined);
                  c.closePreview();
                }}
                testID="market-preview-install"
              />
            </View>
          )}
        </If>
      }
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
              onPress={() => {
                const entry = c.previewEntry();
                if (entry !== null) {
                  void c.openPreview(entry);
                }
              }}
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
