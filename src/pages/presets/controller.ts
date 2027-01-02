import { PresetsNative } from "skills-manager-nsh-native";
import { computed, effect, resource, signal, untracked } from "nsh";
import { agentKeysForTargets, deployFailureText } from "../../lib/deploy";
import { toAppError } from "../../lib/errors";
import { filterPresetSkills, presetMemberSkills } from "../../lib/presets";
import { presetMembershipLocks } from "../../lib/write-locks";
import type {
  AppError,
  InstalledSkill,
  OperationTerminal,
  Preset,
  PresetSkillFailure,
  PresetSyncOutcome,
  SkillDetail,
} from "../../lib/types";
import type { AppStore } from "../../store";
import { presetDrawerRows, type PresetDrawerRow } from "./model";

export type PresetsController = ReturnType<typeof createPresetsController>;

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
    [...store.skills()].sort((a, b) => a.displayName.localeCompare(b.displayName)),
  );
  const drawerSkills = computed(() =>
    filterPresetSkills(librarySkills(), drawerQuery(), store.descriptions()),
  );
  const memberIds = computed<ReadonlySet<string>>(
    () => new Set(preset()?.skillIds ?? []),
  );
  const syncState = computed(() => store.presetSync()[preset()?.id ?? ""]);
  const refreshFailed = computed(() => syncState()?.phase === "failed");
  const drawerRows = computed<PresetDrawerRow[]>(() => {
    const state = syncState();
    return presetDrawerRows(
      drawerSkills(), memberIds(), state?.membership, store.updatingSkillIds(), state !== undefined,
    );
  });

  const previewSkill = signal<InstalledSkill | null>(null);
  const previewOpen = signal(false);
  const previewId = computed(() => {
    const id = previewOpen() ? previewSkill()?.id : null;
    return id != null && store.skills().some((skill) => skill.id === id) ? id : null;
  });
  const previewSource = computed(() => {
    const id = previewId();
    return id == null ? null : { id, revision: store.libraryRevision() };
  });
  const previewResource = resource(
    previewSource,
    async (source, { signal }): Promise<SkillDetail | null> => {
      try {
        return await store.loadSkillDetail(source.id, signal);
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
      store.agents().find((item) => item.key === failure.agentKey)?.display_name ??
      failure.agentKey;
    return text("presets.notice.failure", {
      skill: failure.skillName,
      agent,
      reason: deployFailureText(text, store.errorText, failure.error),
    });
  }

  function settleMembership(
    name: string,
    snapshot: OperationTerminal<PresetSyncOutcome>,
  ): void {
    if (snapshot.state === "cancelled") {
      store.toast("info", text("common.cancelled"));
      return;
    }
    if (snapshot.state === "failed") {
      store.notify({ tone: "error", title: text("operation.kind.preset_sync"),
        message: `${name} · ${store.errorText(snapshot.error)}` });
      return;
    }
    const outcome = snapshot.result;
    if (outcome.failures.length > 0) {
      store.notify({ tone: "warning", title: text("operation.kind.preset_sync"),
        message: text("notification.presetFailures", { name, count: outcome.failures.length }),
        details: outcome.failures.map(failureText) });
    }
  }

  function toggleMembership(skill: InstalledSkill, next: boolean): void {
    const current = preset();
    if (current === null || store.presetSync()[current.id] !== undefined || store.updatingSkillIds().has(skill.id)) {
      return;
    }
    store.startPresetOperation(current.id, {
      kind: "preset_sync",
      deploymentAgentKeys: [...new Set([
        ...current.enabledTargets.flatMap((target) => target.agentKeys),
        ...agentKeysForTargets(store.agents(), current.enabledTargets),
      ])],
      label: { name: current.name, source: "preset" },
      locks: presetMembershipLocks(
        current.enabledTargets.map((item) => item.rootPath),
        current.id,
        skill.id,
      ),
      run: (task) =>
        PresetsNative.setPresetSkill(current.id, skill.id, next, task.id, task.onEvent),
      onTerminal: (snapshot) => settleMembership(current.name, snapshot),
    }, { skillId: skill.id, included: next });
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
    refreshFailed,
    memberCount: computed(() => preset()?.skillIds.length ?? 0),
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
