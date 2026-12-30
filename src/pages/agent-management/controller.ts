import { computed, signal } from "nsh";
import { FileDialog } from "nsh/desktop";
import * as api from "../../lib/api";
import { toAppError } from "../../lib/errors";
import { homeDirectory } from "../../lib/paths";
import type { AgentDraft, AgentPatch, AgentSummary } from "../../lib/types";
import type { AppStore } from "../../store";
import { createCardDrag, type DragStart } from "./drag";
import {
  abbreviateHome,
  agentDeleteError,
  agentFieldError,
  type AgentErrorField,
} from "./model";

export type AgentEditField = "name" | "global" | "project";

export type AgentManagementController = ReturnType<typeof createAgentManagementController>;

interface FormError {
  field: AgentErrorField;
  message: string;
}

/**
 * The Agent management page's state: which row is being edited, the new-Agent
 * form and the pending deletion. Every write keeps the page as it was when the
 * backend refuses it.
 */
export function createAgentManagementController(store: AppStore) {
  const text = store.text;
  const home = signal<string | null>(homeDirectory());

  const editing = signal<{ key: string; field: AgentEditField } | null>(null);
  const draft = signal("");
  const editError = signal<string | null>(null);
  const saving = signal(false);

  const createOpen = signal(false);
  const createName = signal("");
  const createGlobal = signal("");
  const createProject = signal("");
  const createError = signal<FormError | null>(null);
  const creating = signal(false);

  const deleteTarget = signal<AgentSummary | null>(null);
  const deleteError = signal<string | null>(null);
  const deleting = signal(false);
  const refreshing = signal(false);
  const isBusy = (key: string) => store.agentDeploymentPending().has(key);
  const deletingBusy = computed(() => {
    const target = deleteTarget();
    return target !== null && isBusy(target.key);
  });

  const cardDrag = createCardDrag({
    agents: () => store.agents(),
    saveOrder: (keys) => store.setAgentOrder(keys),
  });

  function pathLabel(path: string): string {
    return abbreviateHome(path, home());
  }

  /** Reloads the Agent list; the button shows a spinner until it answers. */
  async function refresh(): Promise<void> {
    if (refreshing()) {
      return;
    }
    refreshing.set(true);
    try {
      await store.refreshAgents();
    } finally {
      refreshing.set(false);
    }
  }

  function startEdit(agent: AgentSummary, field: AgentEditField): void {
    if (!agent.is_custom || saving() || isBusy(agent.key)) {
      return;
    }
    editing.set({ key: agent.key, field });
    editError.set(null);
    draft.set(
      field === "name"
        ? agent.display_name
        : field === "global"
          ? pathLabel(agent.skills_path)
          : store.agentRecords().find((record) => record.key === agent.key)
              ?.projectSkillsPath ?? "",
    );
  }

  function editDraft(value: string): void {
    draft.set(value);
    editError.set(null);
  }

  function cancelEdit(): void {
    if (saving()) {
      return;
    }
    editing.set(null);
    editError.set(null);
    draft.set("");
  }

  function describe(error: unknown): FormError {
    const appError = toAppError(error);
    const mapped = agentFieldError(appError, text);
    if (mapped.field !== "form") {
      return mapped;
    }
    return { field: "form", message: store.errorText(appError) };
  }

  async function saveEdit(): Promise<void> {
    const current = editing();
    if (current === null || saving() || isBusy(current.key)) {
      return;
    }
    const agent = store.agents().find((item) => item.key === current.key);
    if (agent === undefined) {
      cancelEdit();
      return;
    }

    const value = draft();
    if (current.field === "name" && value.trim() === "") {
      editError.set(text("common.nameRequired"));
      return;
    }
    const patch: AgentPatch =
      current.field === "name"
        ? { displayName: value.trim() }
        : current.field === "global"
          ? { globalSkillsPath: value }
          : { projectSkillsPath: value };

    saving.set(true);
    editError.set(null);
    try {
      await store.updateAgent(agent.key, patch);
      editing.set(null);
      draft.set("");
      const name = current.field === "name" ? value.trim() : agent.display_name;
      store.notify("success", text("agents.updated", { name }));
    } catch (error) {
      const failure = describe(error);
      editError.set(failure.message);
    } finally {
      saving.set(false);
    }
  }

  /** Opens the platform picker; cancelling leaves the field as it was. */
  async function chooseDirectory(target: "edit" | "create"): Promise<void> {
    try {
      const picked = await FileDialog.openFolder();
      if (picked === null) {
        return;
      }
      const abbreviated = pathLabel(picked);
      if (target === "edit") {
        draft.set(abbreviated);
        editError.set(null);
      } else {
        createGlobal.set(abbreviated);
        createError.set(null);
      }
    } catch (error) {
      const message = store.errorText(toAppError(error));
      if (target === "edit") {
        editError.set(message);
      } else {
        createError.set({ field: "global", message });
      }
    }
  }

  function openCreate(): void {
    createName.set("");
    createGlobal.set("");
    createProject.set("");
    createError.set(null);
    createOpen.set(true);
  }

  function closeCreate(): void {
    if (!creating()) {
      createOpen.set(false);
    }
  }

  function editCreateName(value: string): void {
    createName.set(value);
    createError.set(null);
  }

  function editCreateGlobal(value: string): void {
    createGlobal.set(value);
    createError.set(null);
  }

  function editCreateProject(value: string): void {
    createProject.set(value);
    createError.set(null);
  }

  async function submitCreate(): Promise<void> {
    if (creating()) {
      return;
    }
    const name = createName().trim();
    if (name === "") {
      createError.set({ field: "name", message: text("common.nameRequired") });
      return;
    }
    const draftValue: AgentDraft = {
      displayName: name,
      globalSkillsPath: createGlobal(),
      projectSkillsPath: createProject().trim() === "" ? null : createProject(),
    };

    creating.set(true);
    createError.set(null);
    try {
      await store.createAgent(draftValue);
      createOpen.set(false);
      store.notify("success", text("agents.created", { name }));
    } catch (error) {
      createError.set(describe(error));
    } finally {
      creating.set(false);
    }
  }

  /** Starts a drag on a card whose page is not being edited. */
  async function beginDrag(start: DragStart): Promise<void> {
    if (editing() !== null) {
      return;
    }
    await cardDrag.beginDrag(start);
  }

  function requestDelete(agent: AgentSummary): void {
    if (!agent.is_custom || isBusy(agent.key)) {
      return;
    }
    deleteError.set(null);
    deleteTarget.set(agent);
  }

  function closeDelete(): void {
    if (!deleting()) {
      deleteTarget.set(null);
      deleteError.set(null);
    }
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteTarget();
    if (target === null || deleting() || isBusy(target.key)) {
      return;
    }
    deleting.set(true);
    deleteError.set(null);
    try {
      await store.deleteAgent(target.key);
      deleteTarget.set(null);
      store.notify("success", text("agents.deleted", { name: target.display_name }));
    } catch (error) {
      const failure = toAppError(error);
      deleteError.set(agentDeleteError(failure, text) ?? store.errorText(failure));
    } finally {
      deleting.set(false);
    }
  }

  return {
    isBusy,
    deletingBusy,
    pathLabel,
    refreshing,
    refresh,
    editing,
    draft,
    editError,
    saving,
    startEdit,
    editDraft,
    cancelEdit,
    saveEdit,
    chooseDirectory,
    createOpen,
    createName,
    createGlobal,
    createProject,
    createError,
    creating,
    openCreate,
    closeCreate,
    editCreateName,
    editCreateGlobal,
    editCreateProject,
    submitCreate,
    deleteTarget,
    deleteError,
    deleting,
    requestDelete,
    closeDelete,
    confirmDelete,
    attachList: cardDrag.attachList,
    reportScroll: cardDrag.reportScroll,
    draggingKey: cardDrag.draggingKey,
    dragActive: cardDrag.dragActive,
    draggedAgent: cardDrag.draggedAgent,
    ghost: cardDrag.ghost,
    ghostX: cardDrag.ghostX,
    ghostY: cardDrag.ghostY,
    dragOrder: cardDrag.dragOrder,
    beginDrag,
    dragTo: cardDrag.dragTo,
    finishDrag: cardDrag.finishDrag,
    cancelDrag: cardDrag.cancelDrag,
  };
}
