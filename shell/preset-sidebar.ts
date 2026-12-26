import { signal } from "nsh";
import { toAppError } from "../lib/errors";
import type { Preset } from "../lib/types";
import type { AppStore } from "../store";

function presetNameTaken(error: unknown): boolean {
  const appError = toAppError(error);
  const details = appError.details;
  return (
    appError.code === "CONFLICT" &&
    details !== null &&
    typeof details === "object" &&
    (details as { reason?: unknown }).reason === "preset_name_taken"
  );
}

/** Dialog create, rename and delete state for the sidebar's Presets section. */
export function createPresetSidebarController(store: AppStore) {
  const createOpen = signal(false);
  const createName = signal("");
  const createError = signal<string | null>(null);
  const createBusy = signal(false);
  const renameTarget = signal<Preset | null>(null);
  const editName = signal("");
  const editError = signal<string | null>(null);
  const renameBusy = signal(false);
  const deleteTarget = signal<Preset | null>(null);
  const deleteBusy = signal(false);

  function resetCreate(): void {
    createOpen.set(false);
    createName.set("");
    createError.set(null);
  }

  function startCreate(): void {
    createName.set("");
    createError.set(null);
    createOpen.set(true);
  }

  function closeCreate(): void {
    if (!createBusy()) {
      resetCreate();
    }
  }

  async function submitCreate(): Promise<void> {
    if (createBusy()) {
      return;
    }
    const name = createName().trim();
    if (name === "") {
      createError.set(store.text("presets.nameInvalid"));
      return;
    }
    createBusy.set(true);
    createError.set(null);
    try {
      await store.createPreset(name);
      resetCreate();
    } catch (error) {
      createError.set(
        presetNameTaken(error)
          ? store.text("presets.nameTaken")
          : `${store.text("presets.createFailed")}: ${store.errorText(toAppError(error))}`,
      );
    } finally {
      createBusy.set(false);
    }
  }

  function resetRename(): void {
    renameTarget.set(null);
    editName.set("");
    editError.set(null);
  }

  function startRename(preset: Preset): void {
    editName.set(preset.name);
    editError.set(null);
    renameTarget.set(preset);
  }

  function cancelRename(): void {
    if (!renameBusy()) {
      resetRename();
    }
  }

  async function submitRename(): Promise<void> {
    const target = renameTarget();
    if (target === null || renameBusy()) {
      return;
    }
    const name = editName().trim();
    if (name === "") {
      editError.set(store.text("presets.nameInvalid"));
      return;
    }
    if (target.name === name) {
      resetRename();
      return;
    }
    renameBusy.set(true);
    editError.set(null);
    try {
      await store.renamePreset(target.id, name);
      resetRename();
    } catch (error) {
      editError.set(
        presetNameTaken(error)
          ? store.text("presets.nameTaken")
          : `${store.text("presets.renameFailed")}: ${store.errorText(toAppError(error))}`,
      );
    } finally {
      renameBusy.set(false);
    }
  }

  function requestDelete(preset: Preset): void {
    deleteTarget.set(preset);
  }

  function closeDelete(): void {
    if (!deleteBusy()) {
      deleteTarget.set(null);
    }
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteTarget();
    if (target === null || deleteBusy()) {
      return;
    }
    deleteBusy.set(true);
    try {
      await store.deletePreset(target.id);
      deleteTarget.set(null);
    } catch (error) {
      store.notify(
        "error",
        `${store.text("presets.deleteFailed")}: ${store.errorText(toAppError(error))}`,
      );
    } finally {
      deleteBusy.set(false);
    }
  }

  return {
    createOpen,
    createName,
    createError,
    createBusy,
    renameTarget,
    editName,
    editError,
    renameBusy,
    deleteTarget,
    deleteBusy,
    startCreate,
    closeCreate,
    submitCreate,
    startRename,
    cancelRename,
    submitRename,
    requestDelete,
    closeDelete,
    confirmDelete,
  };
}

export type PresetSidebarController = ReturnType<typeof createPresetSidebarController>;
