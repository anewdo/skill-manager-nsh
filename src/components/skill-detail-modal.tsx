import { Scroll, View, type JSX } from "nsh";
import { Banner, Button, Card, Label, LoadingState, Markdown, Modal } from "./ui";
import { skillBody } from "../lib/format";
import type { AppError, SkillDetail } from "../lib/types";
import type { AppStore } from "../store";

/** An installed Skill's description and SKILL.md, shared by every preview dialog. */
export function SkillDetailModal(props: {
  store: AppStore;
  open: boolean;
  title: string;
  subtitle?: string;
  closeLabel: string;
  footer?: JSX.Element;
  onClose: () => void;
  onClosed: () => void;
  loading: boolean;
  error: AppError | null;
  detail: SkillDetail | null;
  onRetry: () => void;
}) {
  const text = props.store.text;
  return (
    <Modal
      open={props.open}
      size="lg"
      title={props.title}
      subtitle={props.subtitle}
      closeLabel={props.closeLabel}
      onClose={props.onClose}
      onClosed={props.onClosed}
      footer={props.footer}
    >
      <View class="gap-3">
        <If when={props.error}>
          {(error) => (
            <Banner tone="danger" message={props.store.errorText(error())}>
              <Button
                label={text("common.retry")}
                variant="ghost"
                size="sm"
                onPress={props.onRetry}
              />
            </Banner>
          )}
        </If>
        <If when={props.detail === null && props.loading}>
          {() => <LoadingState label={text("common.loading")} />}
        </If>
        <If when={props.detail}>
          {(value) => (
            <Scroll class="max-h-[480px]" contentClass="gap-3">
              <If when={value().local.metadata?.description}>
                {(description) => <Label tone="muted">{description()}</Label>}
              </If>
              <If when={value().local.skill_md_error}>
                {(error) => (
                  <Banner
                    tone="danger"
                    message={`${text("library.detail.skillMdError")}: ${props.store.errorText(error())}`}
                  />
                )}
              </If>
              <If when={value().local.skill_md}>
                {(markdown) => (
                  <Card class="p-4">
                    <Markdown source={skillBody(markdown())} />
                  </Card>
                )}
              </If>
              <If
                when={
                  value().local.skill_md === null &&
                  value().local.skill_md_error === null &&
                  value().local.state !== "missing"
                }
              >
                {() => (
                  <Label tone="muted">{text("library.detail.noSkillMd")}</Label>
                )}
              </If>
            </Scroll>
          )}
        </If>
      </View>
    </Modal>
  );
}
