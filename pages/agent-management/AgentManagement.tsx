import {
  computed,
  keymap,
  List,
  Overlay,
  PanResponder,
  View,
  windowSize,
  type PanResponderGestureState,
  type ViewRef,
} from "nsh";
import { AgentBrand } from "../../components/agent-brand";
import { Icon } from "../../components/icon";
import {
  Badge,
  Banner,
  Button,
  Card,
  EmptyState,
  IconButton,
  Label,
  LoadingState,
  Modal,
  Notices,
  Page,
  PageHeader,
  Switch,
  TextField,
  Toolbar,
} from "../../components/ui";
import type { AgentSummary } from "../../lib/types";
import type { AppStore } from "../../store";
import {
  createAgentManagementController,
  type AgentEditField,
  type AgentManagementController,
} from "./controller";
import type { AgentErrorField } from "./model";

/** The sidebar and the page's side paddings, which a card's grid does not have. */
const PAGE_INSET = 248;
/** The narrowest a card may be before the grid drops to fewer columns. */
const CARD_MIN_WIDTH = 264;

/** One row's editor, shown in place of its text until saved or cancelled. */
function InlineEditor(props: {
  store: AppStore;
  controller: AgentManagementController;
  field: AgentEditField;
  /** The column's name, when the row's own label does not name it. */
  label?: string;
  placeholder?: string;
}) {
  const text = props.store.text;
  const c = props.controller;
  // Escape cancels the row; the binding goes away with this editor.
  keymap.bind("escape", () => c.cancelEdit());

  return (
    <View class="gap-1">
      <View class="h-8 flex-row items-center gap-1.5">
        <If when={props.label}>
          {(label) => (
            <Label variant="caption" tone="muted" class="w-8">
              {label()}
            </Label>
          )}
        </If>
        <TextField
          class="flex-1"
          value={c.draft()}
          placeholder={props.placeholder}
          onChange={(value) => c.editDraft(value)}
          onSubmit={() => void c.saveEdit()}
          testID={`agent-edit-input-${props.field}`}
        />
        <If when={props.field === "global"}>
          {() => (
            <IconButton
              icon="folder"
              size="sm"
              label={text("agents.chooseDirectory")}
              onPress={() => void c.chooseDirectory("edit")}
              testID="agent-edit-choose-directory"
            />
          )}
        </If>
        <IconButton
          icon="check"
          tone="primary"
          size="sm"
          label={text("agents.save")}
          busy={c.saving()}
          onPress={() => void c.saveEdit()}
          testID={`agent-edit-save-${props.field}`}
        />
        <IconButton
          icon="close"
          size="sm"
          label={text("common.cancel")}
          onPress={c.cancelEdit}
          testID={`agent-edit-cancel-${props.field}`}
        />
      </View>
      <If when={c.editError()}>
        {(message) => (
          <Label variant="caption" tone="danger" testID="agent-edit-error">
            {message()}
          </Label>
        )}
      </If>
    </View>
  );
}

/**
 * One Agent's card as it is drawn: its two workspaces, the switch that lists it
 * and its own actions. The row's own accessor keeps the reused cell current.
 */
function AgentCardBody(props: {
  store: AppStore;
  controller: AgentManagementController;
  agent: () => AgentSummary;
  testID: string;
  /** Drawn as the copy lifted under the pointer. */
  lifted?: boolean;
  /** The grip's drag handlers, when the card is the list's own. */
  gripHandlers?: ReturnType<typeof PanResponder.create>["panHandlers"];
}) {
  const text = props.store.text;
  const c = props.controller;
  const agent = props.agent;

  const editingField = (): AgentEditField | null => {
    const current = c.editing();
    return current !== null && current.key === agent().key ? current.field : null;
  };
  const editButton = (field: AgentEditField) => (
    <IconButton
      icon="rename"
      size="sm"
      label={text("agents.edit")}
      onPress={() => c.startEdit(agent(), field)}
      testID={`agent-edit-${field}-${agent().key}`}
    />
  );

  return (
    <Card
      class="gap-1.5 px-3 py-2.5"
      lifted={props.lifted === true}
      testID={props.testID}
    >
      <View class="flex-row items-center gap-1.5">
        <View
          class="-ml-1.5 h-8 w-6 items-center justify-center rounded-md hover:bg-accent active:bg-accent"
          style={{ cursor: c.draggingKey() === agent().key ? "grabbing" : "grab" }}
          accessibilityLabel={text("agents.dragHint")}
          testID={`agent-drag-${agent().key}`}
          {...(props.gripHandlers ?? {})}
        >
          <Icon
            name="grip"
            size={16}
            color={c.draggingKey() === agent().key ? "primary" : "muted-foreground"}
          />
        </View>
        <AgentBrand agentKey={agent().key} size={32} />
        <View class="flex-1 justify-center">
          <If
            when={editingField() === "name"}
            else={
              <View class="flex-row items-center gap-1">
                <Label lines={1} class="flex-1">
                  {agent().display_name}
                </Label>
                <If when={agent().is_custom}>{() => editButton("name")}</If>
              </View>
            }
          >
            {() => (
              <InlineEditor
                store={props.store}
                controller={c}
                field="name"
                placeholder={text("agents.namePlaceholder")}
              />
            )}
          </If>
        </View>
        <If when={agent().is_custom}>
          {() => (
            <IconButton
              icon="trash"
              tone="danger"
              size="sm"
              label={text("agents.delete")}
              onPress={() => c.requestDelete(agent())}
              testID={`agent-delete-${agent().key}`}
            />
          )}
        </If>
        <Switch
          size="sm"
          checked={agent().visible}
          disabled={props.store.agentVisibilityPending().has(agent().key)}
          label={agent().display_name}
          onChange={(visible) => void props.store.setAgentVisible(agent().key, visible)}
          testID={`agent-manage-visible-${agent().key}`}
        />
      </View>

      <View class="gap-1">
        <If
          when={editingField() === "global"}
          else={
            <View class="h-8 flex-row items-center gap-2">
              <Label variant="caption" tone="muted" class="w-8">
                {text("agents.globalPath")}
              </Label>
              <Label lines={1} class="flex-1">
                {c.pathLabel(agent().skills_path)}
              </Label>
              <If when={agent().is_custom}>{() => editButton("global")}</If>
            </View>
          }
        >
          {() => (
            <InlineEditor
              store={props.store}
              controller={c}
              field="global"
              label={text("agents.globalPath")}
              placeholder="~/.my-agent/skills"
            />
          )}
        </If>

        <If
          when={editingField() === "project"}
          else={
            <View class="h-8 flex-row items-center gap-2">
              <Label variant="caption" tone="muted" class="w-8">
                {text("agents.projectPath")}
              </Label>
              <Label
                tone={agent().project_skills_path === null ? "muted" : "default"}
                lines={1}
                class="flex-1"
              >
                {agent().project_skills_path ??
                  (agent().is_custom ? "" : text("agents.projectNone"))}
              </Label>
              <If when={agent().is_custom}>{() => editButton("project")}</If>
            </View>
          }
        >
          {() => (
            <InlineEditor
              store={props.store}
              controller={c}
              field="project"
              label={text("agents.projectPath")}
            />
          )}
        </If>
      </View>

      <View class="h-5 flex-row items-center justify-end">
        <If when={agent().is_custom}>
          {() => <Badge label={text("agents.custom")} tone="info" />}
        </If>
        <If when={!agent().is_custom}>
          {() => (
            <Badge
              label={agent().detected ? text("agents.detected") : text("agents.notDetected")}
              tone={agent().detected ? "success" : "neutral"}
            />
          )}
        </If>
      </View>
    </Card>
  );
}

/** One card in the grid: the drag surface that lifts it out of its slot. */
function AgentCard(props: {
  store: AppStore;
  controller: AgentManagementController;
  agent: () => AgentSummary;
  /** Its place in the order on screen, where a drag starts. */
  index: () => number;
  /** The grid's columns, which a drag maps the pointer through. */
  columns: () => number;
  /** A drag holds this card, so its slot shows the placeholder instead. */
  hidden: () => boolean;
}) {
  const c = props.controller;
  const agent = props.agent;
  let cardRef: ViewRef | null = null;
  let pressed = false;
  let gesture = 0;

  /** Lifts the card once its own frame in the window is known. */
  const grant = (state: PanResponderGestureState) => {
    pressed = true;
    const ticket = ++gesture;
    const key = agent().key;
    const index = props.index();
    const columns = props.columns();
    void cardRef?.measure().then((measured) => {
      if (!pressed || ticket !== gesture || measured === null) {
        return;
      }
      void c.beginDrag({
        key,
        index,
        columns,
        start: { x: state.x0, y: state.y0 },
        current: { x: state.moveX, y: state.moveY },
        rect: {
          left: measured.pagePosition.x,
          top: measured.pagePosition.y,
          width: measured.bounds.size.width,
          height: measured.bounds.size.height,
        },
      });
    });
  };
  const release = () => {
    pressed = false;
    gesture += 1;
    void c.finishDrag();
  };
  const terminate = () => {
    pressed = false;
    gesture += 1;
    void c.cancelDrag();
  };
  /** A card under a field being edited keeps its presses for that field. */
  const canDrag = () => c.editing() === null && c.ghost() === null;
  // The card's own surface: a drag starts once the pointer travels far enough,
  // so a press that stays put still reaches the control under it.
  const surface = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_event, state) =>
      canDrag() && Math.abs(state.dx) + Math.abs(state.dy) > 4,
    onPanResponderGrant: (_event, state) => grant(state),
    onPanResponderRelease: release,
    onPanResponderTerminate: terminate,
    onPanResponderTerminationRequest: () => false,
  });
  // The grip is the explicit handle: a press there drags without waiting.
  const grip = PanResponder.create({
    onStartShouldSetPanResponder: () => canDrag(),
    onPanResponderGrant: (_event, state) => grant(state),
    onPanResponderRelease: release,
    onPanResponderTerminate: terminate,
    onPanResponderTerminationRequest: () => false,
  });

  return (
    <View
      ref={(node) => {
        cardRef = node;
      }}
      style={{
        opacity: props.hidden() ? 0 : 1,
        pointerEvents: props.hidden() ? "none" : "auto",
        cursor: c.draggingKey() === agent().key ? "grabbing" : "grab",
      }}
      testID={`agent-drag-surface-${agent().key}`}
      {...surface.panHandlers}
    >
      <AgentCardBody
        store={props.store}
        controller={c}
        agent={agent}
        testID={`agent-manage-${agent().key}`}
        gripHandlers={grip.panHandlers}
      />
    </View>
  );
}

/** The message of the new-Agent form's field, when the write was refused there. */
function CreateFieldError(props: {
  controller: AgentManagementController;
  field: AgentErrorField;
}) {
  return (
    <If when={props.controller.createError()?.field === props.field}>
      {() => (
        <Label variant="caption" tone="danger" testID={`agent-create-error-${props.field}`}>
          {props.controller.createError()?.message ?? ""}
        </Label>
      )}
    </If>
  );
}

/**
 * Every Agent the app knows, with the display preference that the sidebar's
 * workspace section reads and the editing of the custom ones.
 */
export function AgentManagementPage(props: { store: AppStore }) {
  const text = props.store.text;
  const c = createAgentManagementController(props.store);
  const columns = () =>
    Math.max(1, Math.floor((windowSize().width - PAGE_INSET) / CARD_MIN_WIDTH));
  const shown = computed(() => props.store.agents().filter((agent) => agent.visible).length);
  // Escape while dragging puts the card back where it started.
  keymap.bind("escape", () => {
    if (c.dragActive()) {
      void c.cancelDrag();
    }
  });
  // A drag shows the order it would drop into before the write lands.
  const ordered = computed(() => {
    const preview = c.dragOrder();
    const agents = props.store.agents();
    if (preview === null) {
      return agents;
    }
    const rank = new Map(preview.map((key, index) => [key, index]));
    return [...agents].sort(
      (left, right) =>
        (rank.get(left.key) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(right.key) ?? Number.MAX_SAFE_INTEGER),
    );
  });

  return (
    <Page>
      <PageHeader title={text("agents.managementTitle")} />

      <Toolbar>
        <View class="flex-row items-center gap-2">
          <Label variant="caption" tone="muted">
            {text("agents.managementShown", {
              shown: shown(),
              total: props.store.agents().length,
            })}
          </Label>
          <Label variant="caption" tone="muted">
            {text("agents.managementShownHint")}
          </Label>
        </View>
        <View class="flex-1" />
        <Button
          label={text("agents.add")}
          variant="primary"
          onPress={c.openCreate}
          testID="agent-add"
        />
        <Button
          label={text("agents.selectAll")}
          variant="soft"
          size="sm"
          onPress={() => void props.store.setAllAgentsVisible(true)}
          testID="agent-management-select-all"
        />
        <Button
          label={text("agents.selectNone")}
          variant="soft"
          size="sm"
          onPress={() => void props.store.setAllAgentsVisible(false)}
          testID="agent-management-select-none"
        />
        <Button
          label={text("agents.refresh")}
          icon="refresh"
          busy={c.refreshing()}
          onPress={() => void c.refresh()}
          testID="agent-management-refresh"
        />
      </Toolbar>

      <If when={props.store.agentsError()}>
        {(error) => (
          <View class="pb-3">
            <Notices>
              <Banner
                tone="danger"
                message={`${text("agents.listError")}: ${props.store.errorText(error())}`}
              >
                <Button
                  label={text("common.retry")}
                  variant="ghost"
                  size="sm"
                  onPress={() => void props.store.refreshAgents()}
                />
              </Banner>
            </Notices>
          </View>
        )}
      </If>

      <If when={props.store.agents().length === 0}>
        {() =>
          props.store.agentsError() === null ? (
            <LoadingState label={text("agents.loading")} />
          ) : (
            <EmptyState icon="bot" title={text("agents.managementEmpty")} />
          )
        }
      </If>

      <If when={props.store.agents().length > 0}>
        {() => (
          <List<AgentSummary>
            each={ordered()}
            numColumns={columns()}
            estimatedItemSize={166}
            class="flex-1"
            contentClass="gap-3 px-6 pt-2 pb-6"
            testID="agent-management-list"
            ref={(node) => c.attachList(node)}
            onScroll={(event) =>
              c.reportScroll(
                event.offset.y,
                event.contentSize.height,
                event.size.height,
              )
            }
          >
            {(agent, index) => (
              <View class="flex-1">
                <If when={c.ghost()?.key === agent().key}>
                  {() => (
                    <Card
                      placeholder
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        right: 0,
                        bottom: 0,
                      }}
                      testID={`agent-placeholder-${agent().key}`}
                    />
                  )}
                </If>
                <AgentCard
                  store={props.store}
                  controller={c}
                  agent={agent}
                  index={index}
                  columns={columns}
                  hidden={() => c.ghost()?.key === agent().key}
                />
              </View>
            )}
          </List>
        )}
      </If>

      {/* While a drag is held, this layer takes the pointer: the card follows
          it wherever it goes, and a release anywhere lands the card. */}
      <If when={c.dragActive()}>
        {() => (
          <Overlay
            style={{
              pointerEvents: "auto",
              cursor: "grabbing",
              left: 0,
              top: 0,
              right: 0,
              bottom: 0,
            }}
            onMouseMove={(event) =>
              c.dragTo({ x: event.pagePosition.x, y: event.pagePosition.y })
            }
            onMouseUp={() => void c.finishDrag()}
          >
            <View class="flex-1" />
          </Overlay>
        )}
      </If>

      {/* The card lifted under the pointer: a copy of the card, drawn over the page. */}
      <If when={c.draggedAgent()}>
        {(agent) => (
          <Overlay
            style={{ pointerEvents: "box-none", left: 0, top: 0, right: 0, bottom: 0 }}
          >
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                width: c.ghost()?.width ?? 0,
                pointerEvents: "none",
                transform: [
                  { translateX: c.ghostX },
                  { translateY: c.ghostY },
                  { scale: 1.02 },
                ],
              }}
            >
              <AgentCardBody
                store={props.store}
                controller={c}
                agent={agent}
                testID={`agent-drag-ghost-${agent().key}`}
                lifted
              />
            </View>
          </Overlay>
        )}
      </If>

      <Modal
        open={c.createOpen()}
        size="sm"
        title={text("agents.addTitle")}
        closeLabel={text("common.close")}
        onClose={c.closeCreate}
        footer={
          <>
            <Button label={text("common.cancel")} variant="ghost" onPress={c.closeCreate} />
            <Button
              label={text("agents.addSubmit")}
              variant="primary"
              busy={c.creating()}
              onPress={() => void c.submitCreate()}
              testID="agent-create-submit"
            />
          </>
        }
      >
        <View class="gap-3">
          <View class="gap-1">
            <Label variant="caption" tone="muted">
              {text("agents.name")}
            </Label>
            <TextField
              value={c.createName()}
              onChange={c.editCreateName}
              onSubmit={() => void c.submitCreate()}
              testID="agent-create-name"
            />
            <CreateFieldError controller={c} field="name" />
          </View>

          <View class="gap-1">
            <Label variant="caption" tone="muted">
              {text("agents.globalPathLabel")}
            </Label>
            <View class="flex-row items-center gap-2">
              <TextField
                class="flex-1"
                value={c.createGlobal()}
                onChange={c.editCreateGlobal}
                onSubmit={() => void c.submitCreate()}
                testID="agent-create-global"
              />
              <IconButton
                icon="folder"
                label={text("agents.chooseDirectory")}
                onPress={() => void c.chooseDirectory("create")}
                testID="agent-create-choose-directory"
              />
            </View>
            <Label variant="caption" tone="muted">
              {text("agents.globalPathHint")}
            </Label>
            <CreateFieldError controller={c} field="global" />
          </View>

          <View class="gap-1">
            <Label variant="caption" tone="muted">
              {text("agents.projectPathLabel")}
            </Label>
            <TextField
              value={c.createProject()}
              onChange={c.editCreateProject}
              onSubmit={() => void c.submitCreate()}
              testID="agent-create-project"
            />
            <CreateFieldError controller={c} field="project" />
          </View>

          <CreateFieldError controller={c} field="form" />
        </View>
      </Modal>

      <Modal
        open={c.deleteTarget() !== null}
        size="sm"
        title={text("agents.deleteTitle")}
        closeLabel={text("common.close")}
        onClose={c.closeDelete}
        footer={
          <>
            <Button label={text("common.cancel")} variant="ghost" onPress={c.closeDelete} />
            <Button
              label={text("agents.delete")}
              variant="danger"
              busy={c.deleting()}
              onPress={() => void c.confirmDelete()}
              testID="agent-delete-confirm"
            />
          </>
        }
      >
        <Label>
          {text("agents.deleteMessage", { name: c.deleteTarget()?.display_name ?? "" })}
        </Label>
        <If when={c.deleteError()}>
          {(message) => (
            <Label variant="caption" tone="danger" testID="agent-delete-error">
              {message()}
            </Label>
          )}
        </If>
      </Modal>
    </Page>
  );
}
