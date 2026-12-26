import { Button } from "../../../components/ui";
import { SkillDetailModal } from "../../../components/skill-detail-modal";
import type { AppStore } from "../../../store";
import type { PresetsController } from "../controller";

/** The SKILL.md of a Preset member the user explicitly opened for preview. */
export function PresetPreviewModal(props: {
  store: AppStore;
  controller: PresetsController;
}) {
  const text = props.store.text;
  const c = props.controller;
  const detail = () => c.previewDetail();
  return (
    <SkillDetailModal
      store={props.store}
      open={c.previewOpen()}
      title={
        c.previewSkill()?.display_name ??
        detail()?.skill.display_name ??
        text("library.detail.title")
      }
      subtitle={detail()?.local.path}
      closeLabel={text("common.close")}
      footer={
        <Button
          label={text("common.close")}
          variant="ghost"
          onPress={c.closePreview}
          testID="preset-preview-close"
        />
      }
      onClose={c.closePreview}
      onClosed={c.previewClosed}
      loading={c.previewLoading()}
      error={c.previewError()}
      detail={c.previewDetail()}
      onRetry={c.retryPreview}
    />
  );
}
