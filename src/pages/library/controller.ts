import { LibraryNative } from "skills-manager-nsh-native";
import { computed, resource, signal } from "nsh";
import { agentKeysForSkills } from "../../lib/deploy";
import { toAppError } from "../../lib/errors";
import { deleteSkills } from "../../lib/library";
import { pendingOperations } from "../../lib/queue";
import { applyUpdate, checkUpdates } from "../../lib/update";
import { LIBRARY_WRITE_KEY, skillSourceLockKey } from "../../lib/write-locks";
import type {
  AppError,
  CheckUpdatesReport,
  DeleteReport,
  InstalledSkill,
  OperationTerminal,
  SkillDetail,
  UpdateConflictPolicy,
  UpdateOutcome,
} from "../../lib/types";
import type { AppStore } from "../../store";
import {
  allSelected,
  filterCounts,
  filterSkills,
  hasRemoteSource,
  selectedSkills,
  skillById,
  someSelected,
  type StatusFilter,
  type ViewMode,
} from "./model";

export type LibraryController = ReturnType<typeof createLibraryController>;

/**
 * The library page's state and what the user can do on it. Results are
 * reported through the store; progress shows in the app-wide operations indicator.
 */
export function createLibraryController(store: AppStore) {
  const text = store.text;

  const query = signal("");
  const filter = signal<StatusFilter>("all");
  const view = signal<ViewMode>("list");
  const selectedSource = signal<ReadonlySet<string>>(new Set());
  const selecting = signal(false);

  const skills = store.skills;

  const selectedIds = computed<ReadonlySet<string>>(() => {
    const source = selectedSource();
    const ids = new Set(skills().map((skill) => skill.id));
    let stale = false;
    for (const id of source) {
      if (!ids.has(id)) {
        stale = true;
        break;
      }
    }
    if (!stale) {
      return source;
    }
    const kept = new Set<string>();
    for (const id of source) {
      if (ids.has(id)) {
        kept.add(id);
      }
    }
    return kept;
  });

  const detailRequested = signal<string | null>(null);
  const detailMode = signal<"preview" | "status" | null>(null);
  const detailId = computed(() => {
    const id = detailRequested();
    return id !== null && skills().some((skill) => skill.id === id) ? id : null;
  });
  const detailSource = computed(() => {
    const id = detailId();
    return id === null ? null : { id, revision: store.libraryRevision() };
  });
  const detailResource = resource(detailSource, async (source, { signal }): Promise<SkillDetail | null> => {
    try {
      return await store.loadSkillDetail(source.id, signal);
    } catch (error) {
      throw toAppError(error);
    }
  });
  const detail = computed<SkillDetail | null>(() => detailResource() ?? null);
  const detailLoading = () => detailResource.loading();
  const detailError = computed<AppError | null>(
    () => (detailResource.error() as AppError | null) ?? null,
  );

  const renameTarget = signal<InstalledSkill | null>(null);
  const renameValue = signal("");
  const renameError = signal<string | null>(null);
  const deleteIds = signal<string[] | null>(null);
  const overwriteTarget = signal<InstalledSkill | null>(null);

  /** The whole-library check runs or waits: its button shows a spinner in place of its icon. */
  const checking = signal(false);
  /** The Skills whose own checks run or wait: their buttons show spinners. */
  const checkingIds = signal<ReadonlySet<string>>(new Set());

  const filtered = computed(() => filterSkills(skills(), query(), filter()));
  const filteredIds = computed(() => filtered().map((skill) => skill.id));
  const counts = computed(() => filterCounts(skills()));
  const selected = computed(() => selectedSkills(skills(), selectedIds()));
  const allFilteredSelected = computed(() => allSelected(filteredIds(), selectedIds()));
  const someFilteredSelected = computed(() => someSelected(filteredIds(), selectedIds()));
  const busy = computed(() => pendingOperations(store.downloads.queue()).some((operation) =>
    (operation.kind === "delete" || operation.kind === "rename")));
  const checksBlocked = busy;
  const skillBusy = (id: string) => busy() || store.updatingSkillIds().has(id);
  const selectedBusy = computed(() => selected().some((skill) => skillBusy(skill.id)));
  const renameBusy = computed(() => {
    const target = renameTarget();
    return target !== null && skillBusy(target.id);
  });
  const overwriteBusy = computed(() => {
    const target = overwriteTarget();
    return target !== null && skillBusy(target.id);
  });
  const detailSkill = computed(() => detail()?.skill ?? skillById(skills(), detailId()));
  const deleteItems = computed(() => {
    const ids = deleteIds();
    return ids === null ? [] : skills().filter((skill) => ids.includes(skill.id));
  });
  const deleteBusy = computed(() => deleteItems().some((skill) => skillBusy(skill.id)));
  const deleteSingle = computed(() => (deleteItems().length === 1 ? deleteItems()[0] : null));
  /** The Agents the one Skill being deleted is recorded as deployed to. */
  const deleteAgentCount = computed(() => {
    const skill = deleteSingle();
    return skill === null ? 0 : (store.deployments()[skill.id]?.length ?? 0);
  });
  /** How many of the Skills being deleted are recorded as deployed. */
  const deleteDeployedCount = computed(() => {
    const deployments = store.deployments();
    return deleteItems().filter((skill) => (deployments[skill.id]?.length ?? 0) > 0).length;
  });

  function fail(error: unknown): void {
    const message = store.errorText(toAppError(error));
    store.notify({ tone: "error", title: text("operation.failed"), message });
  }

  // Selection

  function toggle(id: string, checked: boolean): void {
    const next = new Set(selectedIds());
    if (checked) {
      next.add(id);
    } else {
      next.delete(id);
    }
    selectedSource.set(next);
  }

  function toggleAll(checked: boolean): void {
    const next = new Set(selectedIds());
    for (const id of filteredIds()) {
      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }
    }
    selectedSource.set(next);
  }

  function clearSelection(): void {
    selectedSource.set(new Set());
  }

  function toggleSelecting(): void {
    if (selecting()) {
      selecting.set(false);
      clearSelection();
      return;
    }
    selecting.set(true);
  }

  // Detail

  function openDetail(skill: InstalledSkill, mode: "preview" | "status"): void {
    detailResource.mutate(null);
    detailMode.set(mode);
    detailRequested.set(skill.id);
  }

  function openPreview(skill: InstalledSkill): void {
    openDetail(skill, "preview");
  }

  function openStatus(skill: InstalledSkill): void {
    openDetail(skill, "status");
  }

  function closeDetail(): void {
    detailRequested.set(null);
    detailMode.set(null);
  }

  /** Drops what the detail dialog showed, once it is gone. */
  function detailClosed(): void {
    if (detailId() === null) {
      detailResource.mutate(null);
    }
  }

  function reloadDetail(): void {
    detailResource.refetch();
  }

  // Rename

  function openRename(skill: InstalledSkill): void {
    if (skillBusy(skill.id)) return;
    closeDetail();
    renameError.set(null);
    renameValue.set(skill.displayName);
    renameTarget.set(skill);
  }

  function closeRename(): void {
    renameTarget.set(null);
    renameError.set(null);
  }

  function editRename(value: string): void {
    renameValue.set(value);
    renameError.set(null);
  }

  function submitRename(): void {
    const target = renameTarget();
    if (target === null || skillBusy(target.id)) {
      return;
    }
    const name = renameValue().trim();
    if (name === "") {
      renameError.set(text("common.nameRequired"));
      return;
    }
    if (name.startsWith(".")) {
      renameError.set(text("library.rename.leadingDot"));
      return;
    }
    if (name === target.displayName) {
      closeRename();
      return;
    }
    store.startOperation({
      kind: "rename",
      locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey(target.id)] },
      run: (task) => LibraryNative.renameSkill(target.id, name, task.id, task.onEvent),
      onTerminal: reportRename,
    });
    closeRename();
  }

  // Delete

  function requestDelete(ids: string[]): void {
    if (ids.length === 0 || ids.some(skillBusy)) {
      return;
    }
    closeDetail();
    deleteIds.set(ids);
  }

  function closeDelete(): void {
    deleteIds.set(null);
  }

  function confirmDelete(): void {
    const items = deleteItems();
    if (deleteBusy()) return;
    closeDelete();
    if (items.length === 0) {
      return;
    }
    store.startOperation({
      kind: "delete",
      deploymentAgentKeys: agentKeysForSkills(store.deployments(), items.map((skill) => skill.id)),
      locks: {
        exclusive: [
          LIBRARY_WRITE_KEY,
          ...items.map((skill) => skillSourceLockKey(skill.id)),
        ],
      },
      run: (task) => deleteSkills(items, task),
      onTerminal: (snapshot) => reportDelete(snapshot, items),
    });
  }

  // Update

  function startUpdate(skill: InstalledSkill, policy: UpdateConflictPolicy): void {
    store.startOperation({
      kind: "apply_update",
      updatingSkillIds: [skill.id],
      run: (task) => applyUpdate(skill.id, policy, task),
      onTerminal: reportUpdate,
    });
  }

  function requestUpdate(skill: InstalledSkill): void {
    if (skillBusy(skill.id)) {
      return;
    }
    closeDetail();
    if (skill.localState === "modified") {
      overwriteTarget.set(skill);
      return;
    }
    startUpdate(skill, "reject");
  }

  function closeOverwrite(): void {
    overwriteTarget.set(null);
  }

  function confirmOverwrite(): void {
    const target = overwriteTarget();
    if (overwriteBusy()) return;
    closeOverwrite();
    if (target !== null) {
      startUpdate(target, "overwrite");
    }
  }

  function checkAll(): void {
    if (checking() || checksBlocked()) {
      return;
    }
    const activeChecks = checkingIds();
    const candidates = skills()
      .filter((skill) => hasRemoteSource(skill.source) && !activeChecks.has(skill.id) && !skillBusy(skill.id));
    const ids = candidates.map((skill) => skill.id);
    if (ids.length === 0) {
      return;
    }
    checking.set(true);
    store.startOperation({
      kind: "check_updates",
      run: (task) => checkUpdates(ids, task),
      onTerminal: (snapshot) => {
        checking.set(false);
        reportCheck(snapshot, candidates);
      },
    });
  }

  function checkOne(skill: InstalledSkill): void {
    if (skillBusy(skill.id) || checking() || checkingIds().has(skill.id)) {
      return;
    }
    checkingIds.set(new Set([...checkingIds(), skill.id]));
    store.startOperation({
      kind: "check_updates",
      run: (task) => checkUpdates([skill.id], task),
      onTerminal: (snapshot) => {
        const remaining = new Set(checkingIds());
        remaining.delete(skill.id);
        checkingIds.set(remaining);
        reportCheck(snapshot, [skill], skill.displayName);
      },
    });
  }

  // Results

  /** The skill an update refused to overwrite, when that is why it failed. */
  function locallyModifiedSkill(error: AppError): InstalledSkill | null {
    if (error.code !== "LOCAL_MODIFIED" || typeof error.details !== "object") {
      return null;
    }
    const id = (error.details as Record<string, unknown> | null)?.skillId;
    return typeof id === "string" ? skillById(skills(), id) : null;
  }

  function reportFailure(snapshot: OperationTerminal): void {
    if (snapshot.state === "cancelled") {
      store.toast("info", text("common.cancelled"));
    } else if (snapshot.state === "failed") {
      const target = locallyModifiedSkill(snapshot.error);
      if (target === null) fail(snapshot.error);
      else overwriteTarget.set(target);
    }
  }

  function reportCheck(snapshot: OperationTerminal<CheckUpdatesReport>, submitted: readonly InstalledSkill[], singleCheckName?: string): void {
    if (snapshot.state !== "succeeded") {
      reportFailure(snapshot);
      return;
    }
    const result = snapshot.result;
    const failed = result.failed.length;
    const available = result.checked.filter((item) => item.update_state === "available").length;
    let summary: string;
    if (result.cancelled) {
      summary = text("library.notice.checkCancelled", { checked: result.checked.length, count: available, failed });
    } else if (failed > 0) {
      summary = text(available === 0 ? "library.notice.checkFailed" : "library.notice.checkDoneFailed", { count: available, failed });
    } else if (singleCheckName !== undefined) {
      summary = text(available > 0 ? "library.notice.checkOneAvailable" : "library.notice.checkOneUpToDate", { name: singleCheckName });
    } else {
      summary = available === 0 ? text("library.notice.checkNone") : text("library.notice.checkDone", { count: available });
    }
    if (failed > 0) {
      const submittedById = new Map(submitted.map((skill) => [skill.id, skill]));
      const processedIds = new Set([...result.failed, ...result.checked].map((item) => item.id));
      store.notify({ tone: "warning", title: text("operation.kind.check_updates"), message: summary,
        details: [
          ...result.failed.map((item) => {
            const skill = submittedById.get(item.id);
            return `${skill?.displayName ?? item.id} · ${skill?.rootRelpath ?? item.id} · ${store.errorText(item.error)}`;
          }),
          ...result.checked.map((item) => text(item.update_state === "available"
            ? "library.notice.checkOneAvailable" : "library.notice.checkOneUpToDate", { name: item.display_name })),
          ...submitted.filter((skill) => result.cancelled && !processedIds.has(skill.id)).map((skill) =>
            `${skill.displayName} · ${skill.rootRelpath} · ${text("common.cancelled")}`),
        ] });
    } else {
      store.toast(result.cancelled || available > 0 ? "info" : "success", summary);
    }
  }

  function reportDelete(snapshot: OperationTerminal<DeleteReport>, submitted: readonly InstalledSkill[]): void {
    if (snapshot.state !== "succeeded") {
      reportFailure(snapshot);
      return;
    }
    const result = snapshot.result;
    const deleted = result.deleted.length;
    const failures = result.failed;
    clearSelection();
    selecting.set(false);
    const summary = failures.length === 0
      ? text("library.notice.deleteDone", { count: deleted })
      : text("library.notice.deletePartial", { count: deleted, failed: failures.length });
    const message = result.cancelled ? `${summary} · ${text("common.cancelled")}` : summary;
    if (failures.length > 0 || result.deleted.some((item) => item.cleanupWarning)) {
      const removedById = new Map(result.deleted.map((item) => [item.id, item]));
      const failedById = new Map(failures.map((item) => [item.id, item]));
      const abnormalDetails: string[] = [];
      const otherDetails: string[] = [];
      for (const skill of submitted) {
        const removed = removedById.get(skill.id);
        const failure = failedById.get(skill.id);
        const status = failure ? store.errorText(failure.error)
          : removed ? text("library.notice.deleteDone", { count: 1 }) : text("common.cancelled");
        const cleanup = removed?.cleanupWarning;
        const detail = `${skill.displayName} · ${skill.rootRelpath} · ${status}${cleanup
          ? ` · ${text("library.notice.deleteCleanupWarning", { detail: cleanup })}` : ""}`;
        (failure || cleanup ? abnormalDetails : otherDetails).push(detail);
      }
      store.notify({ tone: "warning", title: text("operation.kind.delete"),
        message: result.deleted.some((item) => item.cleanupWarning)
          ? `${message} · ${text("notification.cleanupFailures")}` : message, details: [...abnormalDetails, ...otherDetails] });
    } else {
      store.toast(result.cancelled ? "info" : "success", message);
    }
  }

  function reportRename(snapshot: OperationTerminal<InstalledSkill>): void {
    if (snapshot.state !== "succeeded") {
      reportFailure(snapshot);
      return;
    }
    store.toast("success", text("library.notice.renamed", { name: snapshot.result.displayName }));
  }

  function reportUpdate(snapshot: OperationTerminal<UpdateOutcome>): void {
    if (snapshot.state !== "succeeded") {
      reportFailure(snapshot);
      return;
    }
    const result = snapshot.result;
    if (result.copyFailures.length > 0) {
      store.notify({ tone: "warning", title: text("operation.kind.apply_update"),
        message: `${text("library.notice.updated", { name: result.skill.displayName })} · ${text("notification.copyFailures", { count: result.copyFailures.length })}`,
        details: result.copyFailures.map((failure) => text("library.notice.updatedCopiesFailed", { paths: failure.path })),
      });
      return;
    }
    store.toast("success", text("library.notice.updated", { name: result.skill.displayName }));
  }

  return {
    query,
    filter,
    view,
    selectedIds,
    selecting,
    skills,
    filtered,
    counts,
    selected,
    allFilteredSelected,
    someFilteredSelected,
    busy,
    checking,
    checkingIds,
    checksBlocked,
    updatingSkillIds: store.updatingSkillIds,
    skillBusy,
    selectedBusy,
    renameBusy,
    deleteBusy,
    overwriteBusy,
    toggle,
    toggleAll,
    clearSelection,
    toggleSelecting,
    detailOpen: () => detailId() !== null && detailMode() === "preview",
    statusOpen: () => detailId() !== null && detailMode() === "status",
    detail,
    detailSkill,
    detailLoading,
    detailError,
    openPreview,
    openStatus,
    closeDetail,
    detailClosed,
    reloadDetail,
    renameTarget,
    renameValue,
    renameError,
    openRename,
    closeRename,
    editRename,
    submitRename,
    deleteItems,
    deleteSingle,
    deleteAgentCount,
    deleteDeployedCount,
    deleteOpen: () => deleteIds() !== null,
    requestDelete,
    closeDelete,
    confirmDelete,
    overwriteTarget,
    requestUpdate,
    closeOverwrite,
    confirmOverwrite,
    checkAll,
    checkOne,
  };
}
