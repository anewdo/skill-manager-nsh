import { Scroll } from "nsh";
import {
  Banner,
  Button,
  Card,
  Field,
  Label,
  LoadingState,
  Modal,
} from "../../../components/ui";
import { formatBytes } from "../../../lib/format";
import type { AppStore } from "../../../store";
import type { LibraryController } from "../controller";
import { localStateKeys, updateStateKeys } from "../labels";
import { hasRemoteSource, sourceLabel } from "../model";

/** One installed Skill's states, where it lives and where it is deployed. */
export function SkillStatusModal(props: { store: AppStore; controller: LibraryController }) {
  const text = props.store.text;
  const c = props.controller;
  const deployed = () => props.store.deployments()[c.detailSkill()?.id ?? ""] ?? [];
  return (
    <Modal
      open={c.statusOpen()}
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
          <Scroll class="max-h-[460px]" contentClass="gap-3">
            <Card class="gap-2 p-3">
              <Field label={text("library.detail.state")}>
                <Label class="flex-1">{text(localStateKeys[value().skill.local_state])}</Label>
              </Field>
              <Field label={text("library.detail.update")}>
                <Label class="flex-1">{text(updateStateKeys[value().skill.update_state])}</Label>
              </Field>
              <Field label={text("library.detail.path")}>
                <Label class="flex-1" selectable>
                  {value().local.path}
                </Label>
              </Field>
              <If when={value().skill.source}>
                {(source) => (
                  <Field label={text("library.detail.source")}>
                    <Label class="flex-1" selectable>
                      {hasRemoteSource(source()) ? source().source_key : sourceLabel(source())}
                    </Label>
                  </Field>
                )}
              </If>
              <If when={value().skill.source?.source_type === "github"}>
                {() => (
                  <>
                    <Field label={text("library.detail.reference")}>
                      <Label class="flex-1" selectable>
                        {value().skill.source?.git_ref ?? text("library.detail.defaultBranch")}
                      </Label>
                    </Field>
                    <Field label={text("library.detail.repositoryPath")}>
                      <Label class="flex-1" selectable>
                        {value().skill.source?.subpath || "/"}
                      </Label>
                    </Field>
                    <Field label={text("library.detail.revision")}>
                      <Label class="flex-1" selectable>
                        {value().skill.installed_revision ?? "—"}
                      </Label>
                    </Field>
                  </>
                )}
              </If>
              <If when={deployed().length > 0}>
                {() => (
                  <Field label={text("library.detail.deployed")}>
                    <Label class="flex-1">
                      {deployed()
                        .map((agent) => agent.display_name)
                        .join(", ")}
                    </Label>
                  </Field>
                )}
              </If>
              <Field label={text("library.detail.files")}>
                <Label class="flex-1">
                  {value().local.file_count === null
                    ? "—"
                    : `${value().local.file_count} · ${formatBytes(value().local.total_bytes)}`}
                </Label>
              </Field>
              <If when={value().local.metadata?.description}>
                {(description) => (
                  <Field label={text("library.detail.description")}>
                    <Label class="flex-1">{description()}</Label>
                  </Field>
                )}
              </If>
            </Card>
            <If when={value().local.state === "missing"}>
              {() => <Banner tone="warning" message={text("library.detail.missingFilesHint")} />}
            </If>
          </Scroll>
        )}
      </If>
    </Modal>
  );
}
