import { SkillDetailModal } from "../../../components/skill-detail-modal";
import type { AppStore } from "../../../store";
import type { LibraryController } from "../controller";
import { hasRemoteSource, sourceLabel } from "../model";

/** An installed Skill's description and SKILL.md, as the marketplace preview shows them. */
export function SkillPreviewModal(props: { store: AppStore; controller: LibraryController }) {
  const text = props.store.text;
  const c = props.controller;
  const skill = () => c.detailSkill();
  return (
    <SkillDetailModal
      store={props.store}
      open={c.detailOpen()}
      title={skill()?.display_name ?? text("library.detail.title")}
      subtitle={
        hasRemoteSource(skill()?.source ?? null)
          ? sourceLabel(skill()?.source ?? null)
          : text("library.source.local")
      }
      closeLabel={text("common.close")}
      onClose={c.closeDetail}
      onClosed={c.detailClosed}
      loading={c.detailLoading()}
      error={c.detailError()}
      detail={c.detail()}
      onRetry={c.reloadDetail}
    />
  );
}
