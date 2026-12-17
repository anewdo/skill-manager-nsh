import { Scroll } from "nsh";
import { Banner, Button, Card, Label, LoadingState, Markdown, Modal } from "../../../components/ui";
import { skillBody } from "../../../lib/format";
import type { AppStore } from "../../../store";
import type { LibraryController } from "../controller";
import { hasRemoteSource, sourceLabel } from "../model";

/** An installed Skill's description and SKILL.md, as the marketplace preview shows them. */
export function SkillPreviewModal(props: { store: AppStore; controller: LibraryController }) {
  const text = props.store.text;
  const c = props.controller;
  return (
    <Modal
      open={c.detailOpen()}
      size="lg"
      title={c.detailSkill()?.display_name ?? text("library.detail.title")}
      subtitle={
        hasRemoteSource(c.detailSkill()?.source ?? null)
          ? sourceLabel(c.detailSkill()?.source ?? null)
          : text("library.source.local")
      }
      closeLabel={text("common.close")}
      onClose={c.closeDetail}
      onClosed={c.detailClosed}
    >
      <If when={c.detailError()}>
        {(error) => (
          <Banner
            tone="danger"
            message={`${text("library.detail.error")}: ${props.store.errorText(error())}`}
          >
            <Button
              label={text("common.retry")}
              variant="ghost"
              size="sm"
              onPress={c.reloadDetail}
            />
          </Banner>
        )}
      </If>
      <If when={c.detail() === null && c.detailLoading()}>
        {() => <LoadingState label={text("library.detail.loading")} />}
      </If>
      <If when={c.detail()}>
        {(value) => (
          <Scroll class="max-h-[480px]" contentClass="gap-3">
            <Label tone="muted">
              {value().local.metadata?.description || text("library.detail.noDescription")}
            </Label>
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
              {() => <Label tone="muted">{text("library.detail.noSkillMd")}</Label>}
            </If>
          </Scroll>
        )}
      </If>
    </Modal>
  );
}
