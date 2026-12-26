import { computed, effect, resource, signal, untracked, type Signal } from "nsh";
import * as api from "../../lib/api";
import { deployFailureText } from "../../lib/deploy";
import { toAppError } from "../../lib/errors";
import { loadSkillDetail } from "../../lib/library";
import { filterPresetSkills, presetMemberSkills } from "../../lib/presets";
import type {
  AppError,
  InstalledSkill,
  OperationSnapshot,
  Preset,
  PresetSkillFailure,
  PresetSyncOutcome,
  SkillDetail,
} from "../../lib/types";
import type { AppStore } from "../../store";
import { presetDrawerRows, type PresetDrawerRow } from "./model";

export type PresetsController = ReturnType<typeof createPresetsController>;

interface MembershipRequest {
  presetId: string;
  presetName: string;
  skillId: string;
  skillName: string;
  next: boolean;
}

function setKeyActive(
  state: Signal<ReadonlySet<string>>,
  key: string,
  active: boolean,
): void {
  const next = new Set(state());
  if (active) {
    next.add(key);
  } else {
    next.delete(key);
  }
  state.set(next);
}

function clearOptimistic(
  values: Readonly<Record<string, boolean>>,
  key: string,
): Record<string, boolean> {
  const next = { ...values };
  delete next[key];
  return next;
}

export function createPresetsController(store: AppStore) {
  const text = store.text;

  const preset = computed<Preset | null>(() => {
    const id = store.selectedPresetId();
    if (id === null) {
      return null;
    }
    return store.presets().find((item) => item.id === id) ?? null;
  });
  const members = computed<InstalledSkill[]>(() => {
    const current = preset();
    return current === null ? [] : presetMemberSkills(current, store.skills());
  });

  const query = signal("");
  const filtered = computed(() =>
    filterPresetSkills(members(), query(), store.descriptions()),
  );

  const drawerOpen = signal(false);
  const drawerQuery = signal("");
  const librarySkills = computed(() =>
    [...store.skills()].sort((a, b) => a.display_name.localeCompare(b.display_name)),
  );
  const drawerSkills = computed(() =>
    filterPresetSkills(librarySkills(), drawerQuery(), store.descriptions()),
  );
  const memberIds = computed<ReadonlySet<string>>(
    () => new Set(preset()?.skill_ids ?? []),
  );
  const optimistic = signal<Readonly<Record<string, boolean>>>({});
  const pending = signal<ReadonlySet<string>>(new Set());
  const drawerRows = computed<PresetDrawerRow[]>(() =>
    presetDrawerRows(drawerSkills(), memberIds(), optimistic(), pending()),
  );

  const previewSkill = signal<InstalledSkill | null>(null);
  const previewOpen = signal(false);
  const previewResource = resource(
    previewSkill,
    async (skill): Promise<SkillDetail | null> => {
      try {
        return await loadSkillDetail(skill.id);
      } catch (error) {
        throw toAppError(error);
      }
    },
  );
  const previewDetail = computed<SkillDetail | null>(() => previewResource() ?? null);
  const previewLoading = () => previewResource.loading();
  const previewError = computed<AppError | null>(
    () => (previewResource.error() as AppError | null) ?? null,
  );

  function openDrawer(): void {
    if (preset() === null) {
      return;
    }
    drawerQuery.set("");
    drawerOpen.set(true);
  }

  function closeDrawer(): void {
    drawerOpen.set(false);
  }

  function failureText(failure: PresetSkillFailure): string {
    const agent =
      store.agents().find((item) => item.key === failure.agent_key)?.display_name ??
      failure.agent_key;
    return text("presets.notice.failure", {
      skill: failure.skill_name,
      agent,
      reason: deployFailureText(text, store.errorText, failure.error),
    });
  }

  function failureSuffix(failures: readonly PresetSkillFailure[]): string {
    const shown = failures.slice(0, 3).map(failureText).join(" · ");
    return failures.length > 3 ? `${shown} …` : shown;
  }

  function settleMembership(
    request: MembershipRequest,
    snapshot: OperationSnapshot,
  ): void {
    setKeyActive(pending, request.skillId, false);
    optimistic.set(clearOptimistic(optimistic(), request.skillId));
    void store.refreshPresets();

    if (snapshot.state === "cancelled") {
      store.notify("info", text("presets.notice.cancelled"));
      return;
    }
    if (snapshot.state === "failed") {
      store.notify(
        "error",
        snapshot.error === null
          ? text("presets.notice.failed")
          : `${text("presets.notice.failed")}: ${store.errorText(snapshot.error)}`,
      );
      return;
    }
    const outcome = snapshot.result as PresetSyncOutcome | null;
    if (outcome === null) {
      store.notify("error", text("presets.notice.failed"));
      return;
    }
    const summary = text(
      request.next ? "presets.notice.added" : "presets.notice.removed",
      {
        skill: request.skillName,
        name: request.presetName,
        changed: outcome.changed,
        skipped: outcome.skipped,
      },
    );
    if (outcome.failures.length === 0) {
      store.notify("success", summary);
    } else {
      store.notify("warning", `${summary} · ${failureSuffix(outcome.failures)}`);
    }
  }

  function toggleMembership(skill: InstalledSkill, next: boolean): void {
    const current = preset();
    if (current === null || pending().has(skill.id)) {
      return;
    }
    optimistic.set({ ...optimistic(), [skill.id]: next });
    setKeyActive(pending, skill.id, true);
    const request: MembershipRequest = {
      presetId: current.id,
      presetName: current.name,
      skillId: skill.id,
      skillName: skill.display_name,
      next,
    };
    store.startOperation({
      kind: "preset_sync",
      label: { name: current.name, source: "preset" },
      run: (task) =>
        api.setPresetSkill(current.id, skill.id, next, task.id, task.onEvent),
      onTerminal: (snapshot) => settleMembership(request, snapshot),
    });
  }

  function openPreview(skill: InstalledSkill): void {
    previewSkill.set(skill);
    previewOpen.set(true);
  }

  function closePreview(): void {
    previewOpen.set(false);
  }

  /** Drops what the preview showed, once the dialog has finished closing. */
  function previewClosed(): void {
    if (!previewOpen()) {
      previewSkill.set(null);
      previewResource.mutate(null);
    }
  }

  function retryPreview(): void {
    if (previewSkill() !== null) {
      previewResource.refetch();
    }
  }

  // A new Preset starts with its drawer and search closed and its preview
  // dropped. What the effect resets writes state, so it runs untracked: those
  // writes must not schedule the effect that started them.
  let shownPresetId: string | null = null;
  effect(() => {
    const id = preset()?.id ?? null;
    if (id === shownPresetId) {
      return;
    }
    shownPresetId = id;
    untracked(() => {
      drawerOpen.set(false);
      drawerQuery.set("");
      query.set("");
      closePreview();
    });
  });

  return {
    preset,
    members,
    query,
    filtered,
    drawerOpen,
    drawerQuery,
    drawerSkills,
    drawerRows,
    memberCount: computed(() => preset()?.skill_ids.length ?? 0),
    libraryCount: computed(() => store.skills().length),
    openDrawer,
    closeDrawer,
    toggleMembership,
    previewSkill,
    previewOpen,
    previewDetail,
    previewLoading,
    previewError,
    openPreview,
    closePreview,
    previewClosed,
    retryPreview,
  };
}
