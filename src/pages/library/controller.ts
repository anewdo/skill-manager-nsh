import { computed, resource, signal } from "nsh";
import * as api from "../../lib/api";
import { agentKeysForSkills } from "../../lib/deploy";
import { toAppError } from "../../lib/errors";
import { deleteSkills, loadSkillDetail } from "../../lib/library";
import { pendingOperations } from "../../lib/queue";
import { applyUpdate, checkUpdates } from "../../lib/update";
import { LIBRARY_WRITE_KEY, skillSourceLockKey } from "../../lib/write-locks";
import type {
  AppError,
  CheckUpdatesReport,
  DeleteReport,
  InstalledSkill,
  OperationSnapshot,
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
 * reported as toasts; progress shows in the app-wide operations indicator.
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
  /** The open Skill and the library it belongs to: a change loads its detail again. */
  const detailSource = computed(() => {
    const id = detailRequested();
    if (id === null) {
      return null;
    }
    const list = skills();
    return list.some((skill) => skill.id === id) ? { id, list } : null;
  });
  const detailId = computed(() => detailSource()?.id ?? null);
  const detailResource = resource(detailSource, async (source): Promise<SkillDetail | null> => {
    try {
      return await loadSkillDetail(source.id);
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
    store.notify("error", store.errorText(toAppError(error)));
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
    if (name === target.displayName) {
      closeRename();
      return;
    }
    store.startOperation({
      kind: "rename",
      locks: { exclusive: [LIBRARY_WRITE_KEY, skillSourceLockKey(target.id)] },
      run: (task) => api.renameSkill(target.id, name, task.id, task.onEvent),
      onTerminal: report,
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
      onTerminal: report,
    });
  }

  // Update

  function startUpdate(skill: InstalledSkill, policy: UpdateConflictPolicy): void {
    store.startOperation({
      kind: "apply_update",
      updatingSkillIds: [skill.id],
      run: (task) => applyUpdate(skill.id, policy, task),
      onTerminal: report,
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
    const ids = skills()
      .filter((skill) => hasRemoteSource(skill.source) && !activeChecks.has(skill.id) && !skillBusy(skill.id))
      .map((skill) => skill.id);
    if (ids.length === 0) {
      return;
    }
    checking.set(true);
    store.startOperation({
      kind: "check_updates",
      run: (task) => checkUpdates(ids, task),
      onTerminal: (snapshot) => {
        checking.set(false);
        report(snapshot);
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
        const name = skillById(skills(), skill.id)?.displayName ?? skill.id;
        report(snapshot, name);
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

  function report(snapshot: OperationSnapshot, singleCheckName?: string): void {
    if (snapshot.state === "cancelled") {
      store.notify("info", text("common.cancelled"));
      return;
    }
    if (snapshot.state === "failed") {
      if (snapshot.error === null) {
        store.notify("error", text("operation.failed"));
        return;
      }
      const error = toAppError(snapshot.error);
      const target = locallyModifiedSkill(error);
      if (target === null) {
        fail(error);
        return;
      }
      overwriteTarget.set(target);
      return;
    }
    switch (snapshot.kind) {
      case "check_updates": {
        const result = snapshot.result as CheckUpdatesReport | null;
        if (singleCheckName !== undefined) {
          const failure = result?.failed[0];
          if (failure !== undefined) {
            store.notify("warning", store.errorText(failure.error));
            return;
          }
          const available = (result?.checked ?? []).some(
            (item) => item.update_state === "available",
          );
          store.notify(
            available ? "info" : "success",
            text(
              available ? "library.notice.checkOneAvailable" : "library.notice.checkOneUpToDate",
              { name: singleCheckName },
            ),
          );
          return;
        }
        const failed = result?.failed.length ?? 0;
        const available = (result?.checked ?? []).filter(
          (item) => item.update_state === "available",
        ).length;
        if (failed === 0) {
          store.notify(
            "success",
            available === 0
              ? text("library.notice.checkNone")
              : text("library.notice.checkDone", { count: available }),
          );
          return;
        }
        store.notify(
          "warning",
          available === 0
            ? text("library.notice.checkFailed", { failed })
            : text("library.notice.checkDoneFailed", { count: available, failed }),
        );
        return;
      }
      case "delete": {
        const result = snapshot.result as DeleteReport | null;
        const deleted = result?.deleted.length ?? 0;
        const failures = result?.failed ?? [];
        if (failures.some((failure) => failure.error.code === "LOCAL_MODIFIED")) {
          void store.refreshSkills();
        }
        clearSelection();
        selecting.set(false);
        if (failures.length === 0) {
          const cleanupDetails = (result?.deleted ?? [])
            .map((item) => item.cleanupWarning)
            .filter((warning): warning is string => warning != null && warning.length > 0);
          if (cleanupDetails.length > 0) {
            store.notify(
              "warning",
              text("library.notice.deleteCleanupWarning", { detail: cleanupDetails.join("; ") }),
            );
            return;
          }
          store.notify("success", text("library.notice.deleteDone", { count: deleted }));
          return;
        }
        if (deleted === 0 && failures.length === 1) {
          fail(failures[0].error);
          return;
        }
        store.notify(
          "warning",
          text("library.notice.deletePartial", { count: deleted, failed: failures.length }),
        );
        return;
      }
      case "rename": {
        const result = snapshot.result as InstalledSkill | null;
        store.notify("success", text("library.notice.renamed", { name: result?.displayName ?? "" }));
        return;
      }
      case "apply_update": {
        const result = snapshot.result as UpdateOutcome | null;
        const copyFailures = result?.copyFailures ?? [];
        if (copyFailures.length > 0) {
          store.notify(
            "warning",
            text("library.notice.updatedCopiesFailed", {
              paths: copyFailures.map((failure) => failure.path).join(", "),
            }),
          );
          return;
        }
        store.notify("success", text("library.notice.updated", { name: result?.skill.displayName ?? "" }));
        return;
      }
      default:
        return;
    }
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
