import { LayoutAnimation, signal } from "nsh";
import * as api from "../../lib/api";
import { toAppError } from "../../lib/errors";
import type { AgentDraft, AgentPatch, AgentSummary } from "../../lib/types";
import type { AppStore } from "../../store";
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

/** The gap between the grid's cards, as the list's `gap-3` draws it. */
const CARD_GAP = 12;

/** How long a card takes to slide into the slot a drag puts it in. */
const DRAG_MOVE_MS = 150;

/**
 * The Agent management page's state: which row is being edited, the new-Agent
 * form and the pending deletion. Every write keeps the page as it was when the
 * backend refuses it.
 */
export function createAgentManagementController(store: AppStore) {
  const text = store.text;
  const home = signal<string | null>(null);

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

  /** The card being dragged, and the order its moves preview. */
  const dragging = signal<{ key: string; index: number; columns: number } | null>(null);
  const dragOrder = signal<string[] | null>(null);
  const cardSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });

  void api
    .homeDirectory()
    .then((directory) => home.set(directory))
    .catch(() => home.set(null));

  function pathLabel(path: string): string {
    return abbreviateHome(path, home());
  }

  function startEdit(agent: AgentSummary, field: AgentEditField): void {
    if (!agent.is_custom || saving()) {
      return;
    }
    editing.set({ key: agent.key, field });
    editError.set(null);
    draft.set(
      field === "name"
        ? agent.display_name
        : field === "global"
          ? pathLabel(agent.skills_path)
          : agent.project_skills_path ?? "",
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
    if (current === null || saving()) {
      return;
    }
    const agent = store.agents().find((item) => item.key === current.key);
    if (agent === undefined) {
      cancelEdit();
      return;
    }

    const value = draft();
    if (current.field === "name" && value.trim() === "") {
      editError.set(text("agents.nameRequired"));
      return;
    }
    const patch: AgentPatch =
      current.field === "name"
        ? { display_name: value.trim() }
        : current.field === "global"
          ? { global_skills_path: value }
          : { project_skills_path: value };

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
      editError.set(
        failure.field === "form"
          ? `${text("agents.saveFailed")}: ${failure.message}`
          : failure.message,
      );
    } finally {
      saving.set(false);
    }
  }

  /** Opens the platform picker; cancelling leaves the field as it was. */
  async function chooseDirectory(target: "edit" | "create"): Promise<void> {
    try {
      const picked = await api.chooseAgentDirectory();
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
      createError.set({ field: "name", message: text("agents.nameRequired") });
      return;
    }
    const draftValue: AgentDraft = {
      display_name: name,
      global_skills_path: createGlobal(),
      project_skills_path: createProject().trim() === "" ? null : createProject(),
    };

    creating.set(true);
    createError.set(null);
    try {
      await store.createAgent(draftValue);
      createOpen.set(false);
      store.notify("success", text("agents.created", { name }));
    } catch (error) {
      const failure = describe(error);
      createError.set(
        failure.field === "form"
          ? { field: "form", message: `${text("agents.createFailed")}: ${failure.message}` }
          : failure,
      );
    } finally {
      creating.set(false);
    }
  }

  /** A card's frame, so a drag knows how far one card is. */
  function reportCardSize(width: number, height: number): void {
    const current = cardSize();
    if (width > 0 && height > 0 && (current.width !== width || current.height !== height)) {
      cardSize.set({ width, height });
    }
  }

  function draggingKey(): string | null {
    return dragging()?.key ?? null;
  }

  /** Starts a drag from `index` in the order on screen. */
  function beginDrag(key: string, index: number, columns: number): void {
    if (dragging() !== null) {
      return;
    }
    dragging.set({ key, index, columns });
    dragOrder.set(store.agents().map((agent) => agent.key));
  }

  /** Moves the dragged card by the pointer's travel, one card at a time. */
  function dragBy(dx: number, dy: number): void {
    const state = dragging();
    const order = dragOrder();
    if (state === null || order === null) {
      return;
    }
    const size = cardSize();
    const across = Math.round(dx / Math.max(1, size.width + CARD_GAP));
    const down = Math.round(dy / Math.max(1, size.height + CARD_GAP));
    const last = order.length - 1;
    const target = Math.min(Math.max(state.index + down * state.columns + across, 0), last);
    if (target === order.indexOf(state.key)) {
      return;
    }
    const next = order.filter((key) => key !== state.key);
    next.splice(target, 0, state.key);
    // The cells keep their identity, so the reorder can slide instead of jumping.
    LayoutAnimation.configureNext(LayoutAnimation.create(DRAG_MOVE_MS, "easeInEaseOut"));
    dragOrder.set(next);
  }

  /** Drops the card: the order it previewed is saved, and the sidebar follows. */
  async function endDrag(): Promise<void> {
    const state = dragging();
    const order = dragOrder();
    dragging.set(null);
    LayoutAnimation.configureNext(LayoutAnimation.create(DRAG_MOVE_MS, "easeInEaseOut"));
    dragOrder.set(null);
    if (state === null || order === null) {
      return;
    }
    const before = store.agents().map((agent) => agent.key);
    if (before.length === order.length && before.every((key, index) => order[index] === key)) {
      return;
    }
    await store.setAgentOrder(order);
  }

  function requestDelete(agent: AgentSummary): void {
    if (!agent.is_custom) {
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
    if (target === null || deleting()) {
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
      const reason = agentDeleteError(failure, text) ?? store.errorText(failure);
      deleteError.set(`${text("agents.deleteFailed")}: ${reason}`);
    } finally {
      deleting.set(false);
    }
  }

  return {
    pathLabel,
    editing,
    draft,
    editError,
    saving,
    startEdit,
    editDraft,
    cancelEdit,
    saveEdit,
    reportCardSize,
    draggingKey,
    dragOrder,
    beginDrag,
    dragBy,
    endDrag,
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
  };
}
