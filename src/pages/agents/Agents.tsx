import { computed, effect, List, reduceMotion, Scroll, signal, untracked, View, windowSize } from "nsh";
import { AgentBrand } from "../../components/agent-brand";
import { PresetRefreshNotice } from "../../components/preset-refresh-notice";
import {
  Bot,
  Check,
  File,
  Folder,
  Layers,
  Link,
  Package,
  Plus,
  RefreshCw,
  Search,
  SearchX,
  TriangleAlert,
} from "nsh-icon-lucide";
import {
  Badge,
  Banner,
  Button,
  Card,
  Drawer,
  EmptyState,
  Icon,
  Label,
  LoadingState,
  NavList,
  NavRow,
  Notices,
  Page,
  PageHeader,
  Segmented,
  SkeletonCards,
  Switch,
  TextField,
  Tooltip,
} from "../../components/ui";
import type { MessageKey } from "../../i18n";
import { deploymentAnomalyKey, deployReasonKey } from "../../lib/deploy";
import type {
  AgentDirectoryEntry,
  AgentDirectorySnapshot,
  AgentEntryKind,
  AgentManagedSource,
  DeployMode,
  DeployScope,
  DeploymentCandidate,
} from "../../lib/types";
import { gridColumnsFor } from "../../lib/window";
import type { AppStore, TextFn } from "../../store";
import { DrawerToastLayer, DrawerToasts } from "../../shell/Toasts";
import { createAgentsController, type AgentsController } from "./controller";
import { filterEntries } from "./model";
import type { DeploymentRowView } from "./deployment";
import { AgentPreviewModal } from "./components/AgentPreviewModal";
import { ProjectSelect } from "./components/ProjectSelect";

const managedSourceKeys: Record<AgentManagedSource, MessageKey> = {
  skills_sh: "agents.badge.skillsSh",
  import: "library.source.local",
};

const deployModes: readonly DeployMode[] = ["link", "copy"];

const deployModeKeys: Record<DeployMode, MessageKey> = {
  link: "agents.deploy.mode.link",
  copy: "agents.deploy.mode.copy",
};

const scopes: readonly DeployScope[] = ["global", "project"];

const scopeKeys: Record<DeployScope, MessageKey> = {
  global: "scope.global",
  project: "scope.project",
};

const kindIcons: Record<AgentEntryKind, string> = {
  skill: Package,
  library_link: Link,
  external_link: Link,
  dangling_link: Link,
  file: File,
  error: TriangleAlert,
};

function kindIconColor(kind: AgentEntryKind): "muted-foreground" | "warning" | "destructive" {
  if (kind === "error") {
    return "destructive";
  }
  if (kind === "dangling_link") {
    return "warning";
  }
  return "muted-foreground";
}

/** 目录项卡片：有效 Skill 可预览，失效链接可显式清理。 */
function EntryCard(props: {
  text: TextFn;
  entry: AgentDirectoryEntry;
  onOpen: (entry: AgentDirectoryEntry) => void;
  onClear: (entry: AgentDirectoryEntry) => void;
  cleanupBusy: boolean;
  cleanupDisabled: boolean;
  leaving: boolean;
}) {
  return (
    <Card
      class="min-h-[110px] flex-1 gap-1 px-4 py-2.5"
      interactive={!props.leaving}
      onPress={!props.leaving && props.entry.previewable ? () => props.onOpen(props.entry) : undefined}
      testID={`agent-entry-${props.entry.name}`}
    >
      <Label lines={1}>{props.entry.display_name ?? props.entry.name}</Label>
      {/* The description takes two lines and is cut with an ellipsis past them. */}
      <Label variant="caption" tone="muted" lines={2}>
        {props.entry.anomaly === undefined
          ? (props.entry.kind === "error" ? props.entry.detail : props.entry.description) ?? "\u00A0"
          : props.text(deploymentAnomalyKey(props.entry.anomaly))}
      </Label>
      <View class="flex-1" />
      {/* What the entry is, and whether the app deployed it, at the lower corner. */}
      <View class="flex-row items-center gap-1.5">
        <If when={props.entry.kind === "dangling_link"}>
          {() => (
            <Button
              label={props.text("agents.cleanup.action")}
              size="sm"
              variant="danger"
              busy={props.cleanupBusy}
              disabled={props.leaving || props.cleanupDisabled}
              onPress={() => props.onClear(props.entry)}
              testID={`clear-link-${props.entry.name}`}
            />
          )}
        </If>
        <View class="flex-1" />
        <Icon
          icon={kindIcons[props.entry.kind]}
          size={12}
          color={kindIconColor(props.entry.kind)}
        />
        <Badge
          label={
            props.entry.anomaly !== undefined
              ? props.text("agents.badge.anomaly")
              : props.entry.managed
              ? props.text(managedSourceKeys[props.entry.managed_source ?? "import"])
              : props.text("agents.local")
          }
          tone={props.entry.anomaly !== undefined ? "warning" : props.entry.managed ? "success" : "neutral"}
          dot
        />
      </View>
    </Card>
  );
}

function SummaryNumber(props: { value: number | null | undefined; align: "start" | "end" }) {
  const displayed = signal<number | null>(props.value ?? null);
  const visible = signal(true);
  effect(() => {
    const value = props.value;
    const reduced = reduceMotion();
    let timer: ReturnType<typeof setTimeout> | undefined;
    untracked(() => {
      if (reduced) {
        displayed.set(value ?? null);
        visible.set(true);
      } else if (value !== undefined) {
        if (value === displayed()) {
          visible.set(true);
        } else if (displayed() === null) {
          displayed.set(value);
          visible.set(true);
        } else {
          visible.set(false);
          timer = setTimeout(() => {
            displayed.set(value);
            visible.set(true);
          }, 80);
        }
      }
    });
    return () => clearTimeout(timer);
  });
  return (
    <View
      class={`w-10 items-${props.align} motion-safe:transition-opacity ${visible() ? "duration-140" : "duration-80"}`}
      style={{ opacity: visible() ? 1 : 0 }}
    >
      <Label variant="caption" tone="muted" lines={1}>{displayed() ?? "—"}</Label>
    </View>
  );
}

/** One library Skill in the deployment drawer, with its mode and switch. */
function DeploymentRow(props: {
  text: TextFn;
  row: DeploymentRowView;
  onToggle: (candidate: DeploymentCandidate, next: boolean) => void;
  onModeChange: (candidate: DeploymentCandidate, mode: DeployMode) => void;
}) {
  const candidate = () => props.row.candidate;
  const reason = () => props.row.switch.reason;
  const note = () => {
    const current = candidate();
    const currentReason = reason();
    if (currentReason !== null) {
      return props.text(deployReasonKey(currentReason));
    }
    if (current.anomaly !== undefined) return props.text(deploymentAnomalyKey(current.anomaly));
    return null;
  };

  return (
    <View class="flex-row items-center gap-3 px-1 py-2.5">
      <View class="flex-1 gap-0.5">
        <Label lines={1}>{candidate().display_name}</Label>
        <If when={note()}>
          {(noteText) => (
            <Label
              variant="caption"
              tone={reason() !== null || candidate().anomaly !== undefined ? "warning" : "muted"}
              lines={1}
            >
              {noteText()}
            </Label>
          )}
        </If>
        <If when={props.row.presetNote ?? null}>
          {(presetNote) => (
            <Label variant="caption" tone="muted" lines={1}>
              {presetNote()}
            </Label>
          )}
        </If>
      </View>
      <Segmented
        options={deployModes}
        value={props.row.mode}
        label={(option) => props.text(deployModeKeys[option])}
        disabled={props.row.modeDisabled}
        onChange={(mode) => props.onModeChange(candidate(), mode)}
        testID={`deploy-mode-${candidate().skill_id}`}
      />
      <Switch
        checked={props.row.switch.checked}
        disabled={props.row.switch.disabled}
        size="sm"
        label={candidate().display_name}
        onChange={(checked) => props.onToggle(candidate(), checked)}
        testID={`deploy-switch-${candidate().skill_id}`}
      />
    </View>
  );
}

/** 当前作用域的目录导航，展示各目录的可见成员。 */
function AgentList(props: {
  store: AppStore;
  controller: AgentsController;
}) {
  const text = props.store.text;
  const c = props.controller;
  return (
    <View class="w-[180px] shrink-0 border-r border-border" testID="workspace-agents">
      <Scroll class="min-h-0 flex-1" contentClass="gap-0.5 px-3 py-2">
        <NavList>
          <Each of={c.groups()} key={(group) => group.key}>
            {(group) => {
              const selected = () => c.group()?.key === group().key;
              return (
                <NavRow
                  selected={selected()}
                  onPress={() => c.selectGroup(group())}
                  label={group().members.map((member) => member.display_name).join(" / ")}
                  class="px-3 py-1.5"
                  testID={`workspace-target-${group().key}`}
                >
                  <View class="flex-1 flex-col gap-1">
                    <Each of={group().members} key={(member) => member.key}>
                      {(member) => (
                        <View class="flex-row items-center gap-2.5">
                          <AgentBrand agentKey={member().key} size={20} />
                          <Label
                            class="flex-1"
                            tone={selected() ? "onPrimary" : "muted"}
                            variant={selected() ? "strong" : "body"}
                          >
                            {member().display_name}
                          </Label>
                        </View>
                      )}
                    </Each>
                  </View>
                </NavRow>
              );
            }}
          </Each>
        </NavList>
        <If when={c.groups().length === 0}>
          {() => (
            <View class="px-3 py-2">
              <Label variant="caption" tone="muted">
                {text("agents.noneVisible")}
              </Label>
            </View>
          )}
        </If>
      </Scroll>
    </View>
  );
}

/** The Workspace page: global and project Skills directories of every Agent. */
export function AgentsPage(props: { store: AppStore; onManageAgents: () => void }) {
  const text = props.store.text;
  const c = createAgentsController(props.store);
  const toastLayer = DrawerToastLayer();
  const openDrawer = () => {
    c.openDrawer();
    if (c.drawerOpen()) toastLayer?.set(true);
  };
  const showLoading = signal(false);
  effect(() => {
    c.targetSource();
    const loading = c.snapshot() === null && c.directoryLoading();
    untracked(() => showLoading.set(false));
    if (!loading) return;
    const timer = setTimeout(() => showLoading.set(true), 150);
    return () => clearTimeout(timer);
  });

  const cardFrame = signal<{ selected: ReturnType<typeof c.targetSource>; snapshot: AgentDirectorySnapshot | null } | null>(null);
  const cardsLeaving = computed(() => !reduceMotion() && cardFrame()?.snapshot != null &&
    cardFrame()?.selected !== c.targetSource());
  effect(() => {
    if (!cardsLeaving()) return;
    const timer = setTimeout(() => cardFrame.set({ selected: c.targetSource(), snapshot: c.snapshot() }), 80);
    return () => clearTimeout(timer);
  });
  effect(() => {
    const selected = c.targetSource();
    const current = c.snapshot();
    const reduced = reduceMotion();
    untracked(() => {
      if (reduced || cardFrame()?.snapshot == null || cardFrame()?.selected === selected) {
        cardFrame.set({ selected, snapshot: current });
      }
    });
  });
  const cardSnapshot = computed(() => reduceMotion() ? c.snapshot() : cardFrame()?.snapshot ?? null);
  const cardEntries = computed(() => cardSnapshot()?.entries ?? []);
  const cardFiltered = computed(() => filterEntries(cardEntries(), c.query()));
  const cardsVisible = computed(() => !cardsLeaving() && cardSnapshot() !== null);

  const columns = () => gridColumnsFor(windowSize().width);
  const viewState = computed<"no-agent" | "no-project" | "unavailable" | "ready">(() => {
    if (c.agent() === null) {
      return "no-agent";
    }
    if (c.scope() === "project" && c.projectRoot() === null) {
      return "no-project";
    }
    return c.projectUnavailable() ? "unavailable" : "ready";
  });

  const pathText = (): string => {
    const root = c.targetRoot();
    if (root !== null) {
      return root;
    }
    if (c.scope() === "project") {
      return text("agents.projectNone");
    }
    return "—";
  };
  const summaryValue = (key: "managed" | "total") => {
    const value = c.summary();
    if (value === undefined) return showLoading() ? null : undefined;
    return value?.[key] ?? null;
  };

  return (
    <Page>
      <PageHeader title={text("workspace.title")} />
      <View class="h-12 min-w-0 flex-col items-start gap-1 px-6 pb-3">
        <View class="h-4 w-full min-w-0" tooltip={
          <Tooltip align="start" class="max-w-[480px]">
            <Label variant="caption" selectable>{pathText()}</Label>
          </Tooltip>
        }>
          <Label class="w-full min-w-0" variant="caption" tone="muted" lines={1} selectable testID="workspace-path">
            {`${text("workspace.path")}: ${pathText()}`}
          </Label>
        </View>
        <View class="h-4 flex-row items-center gap-2" testID="agents-skill-summary">
          <Label variant="caption" tone="muted">{text("agents.skillSummary")}</Label>
          <View class="flex-row items-center gap-1">
            <SummaryNumber value={summaryValue("managed")} align="end" />
            <Label variant="caption" tone="muted">/</Label>
            <SummaryNumber value={summaryValue("total")} align="start" />
          </View>
        </View>
      </View>

      <View class="flex-row items-center pb-3">
        <View class="w-[180px] shrink-0 flex-row items-center pl-6">
          <Segmented
            options={scopes}
            value={c.scope()}
            size="md"
            label={(option) => text(scopeKeys[option])}
            onChange={c.scope.set}
            testID="workspace-scope"
          />
        </View>
        <If when={c.scope() === "project"}>
          {() => (
            <ProjectSelect
              class="w-[180px]"
              value={c.projectRoot()}
              options={c.projectOptions()}
              placeholder={text("workspace.chooseProject")}
              emptyLabel={text("workspace.projectHistoryEmpty")}
              chooseProjectLabel={text("workspace.chooseProject")}
              removeLabel={text("workspace.removeProject")}
              label={text("workspace.chooseProject")}
              onSelect={c.useProject}
              onChooseProject={() => void c.chooseProject()}
              onRemove={c.removeProject}
              testID="workspace-project-picker"
            />
          )}
        </If>
        <View class="flex-1" />
        <View class="flex-row items-center gap-3 pr-6">
          <TextField
            class="w-[240px]"
            icon={Search}
            value={c.query()}
            placeholder={text("common.searchSkills")}
            clearLabel={text("common.clear")}
            onChange={(value) => c.query.set(value)}
            testID="agents-search"
          />
          <Button
            label={text("agents.deploy.addSkill")}
            icon={Plus}
            variant="primary"
            disabled={c.targetRoot() === null}
            onPress={openDrawer}
            testID="agents-deploy-open"
          />
          <Button
            label={text("common.refresh")}
            icon={RefreshCw}
            busy={c.busy()}
            onPress={c.refresh}
            testID="agents-refresh"
          />
        </View>
      </View>

      <View class="min-h-0 flex-1 flex-row">
        <AgentList store={props.store} controller={c} />

        <View class="min-w-0 flex-1">
          <If
            when={viewState() === "no-agent"}
            else={
              <If
                when={viewState() === "no-project"}
                else={
                  <If
                    when={viewState() === "unavailable"}
                    else={
                        <If when={c.agent() !== null}>
                          {() => (
                            <View class="min-h-0 flex-1">
                              <If when={c.pendingInspection().notes.length > 0}>
                                {() => (
                                  <View class="pt-2 pb-3">
                                    <Notices>
                                      <Banner
                                        tone={c.pendingInspection().paused ? "warning" : "info"}
                                        message={`${text(
                                          c.pendingInspection().paused
                                            ? "agents.deploy.pausedBanner"
                                            : "agents.deploy.notesBanner",
                                        )} ${c.pendingInspection().notes.join(" · ")}`}
                                      />
                                    </Notices>
                                  </View>
                                )}
                              </If>
                              <If when={c.pendingError()}>
                                {(error) => (
                                  <Notices>
                                    <Banner tone="danger" message={props.store.errorText(error())} />
                                  </Notices>
                                )}
                              </If>

                                <Notices>
                                  <PresetRefreshNotice store={props.store} failed={c.presetRefreshFailed()} />
                                </Notices>

                                <If when={c.presetButtons().length > 0}>
                                  {() => (
                                    <View
                                      class="flex-row flex-wrap items-center gap-2 px-6 pb-3"
                                      testID="agent-presets"
                                    >
                                      <Label variant="caption" tone="muted">
                                        {text("agents.presets.label")}
                                      </Label>
                                      <Each
                                        of={c.presetButtons()}
                                        key={(item) => item.preset.id}
                                      >
                                        {(item) => (
                                          <Button
                                            label={item().preset.name}
                                            icon={item().enabled ? Check : Layers}
                                            variant={item().enabled ? "success" : "secondary"}
                                            size="sm"
                                            busy={item().pending}
                                            disabled={item().disabled && !item().pending}
                                            onPress={() => c.togglePreset(item().preset)}
                                            testID={`agent-preset-${item().preset.id}`}
                                          />
                                        )}
                                      </Each>
                                    </View>
                                  )}
                                </If>

                                  <If when={c.scanError() ?? c.snapshot()?.error ?? null}>
                                    {(error) => (
                                      <View class="pb-3">
                                        <Notices>
                                          <Banner
                                            tone="danger"
                                            message={props.store.errorText(error())}
                                          >
                                            <Button
                                              label={text("common.retry")}
                                              variant="ghost"
                                              size="sm"
                                              onPress={c.refresh}
                                            />
                                          </Banner>
                                        </Notices>
                                      </View>
                                    )}
                                  </If>

                                  <If when={(c.snapshot()?.issues.length ?? 0) > 0}>
                                    {() => (
                                      <View class="pb-3">
                                        <Notices>
                                          <Banner
                                            tone="warning"
                                            message={`${text("agents.issueCount", {
                                              count: c.snapshot()?.issues.length ?? 0,
                                            })}${c.snapshot()?.issues[0]?.path ? `: ${c.snapshot()?.issues[0]?.path}` : ""}`}
                                          />
                                        </Notices>
                                      </View>
                                    )}
                                  </If>

                                  <If when={c.snapshot()?.truncated === true}>
                                    {() => (
                                      <View class="pb-3">
                                        <Notices>
                                          <Banner tone="info" message={text("agents.truncated")} />
                                        </Notices>
                                      </View>
                                    )}
                                  </If>

                                  <View class="relative min-h-0 flex-1">
                                    <If when={showLoading() && !cardsLeaving()}>
                                      {() => (
                                        <View class="absolute inset-0">
                                          <SkeletonCards columns={columns()} />
                                        </View>
                                      )}
                                    </If>
                                    <View
                                      class={`min-h-0 flex-1 motion-safe:transition-opacity ${cardsLeaving() ? "duration-80" : "duration-140"}`}
                                      style={{ opacity: cardsVisible() ? 1 : 0, pointerEvents: cardsLeaving() ? "none" : "auto" }}
                                    >
                                      <If when={cardSnapshot()?.exists === false}>
                                        {() => (
                                          <EmptyState
                                            icon={Folder}
                                            title={text("agents.empty")}
                                          />
                                        )}
                                      </If>

                                      <If when={cardSnapshot()?.exists === true && cardEntries().length === 0}>
                                        {() => (
                                          <EmptyState
                                            icon={Folder}
                                            title={text("agents.noEntries")}
                                          />
                                        )}
                                      </If>

                                      <If when={cardEntries().length > 0 && cardFiltered().length === 0}>
                                        {() => <EmptyState icon={SearchX} title={text("common.noMatches")} />}
                                      </If>

                                      <View class="min-h-0 flex-1" style={{ display: cardFiltered().length > 0 ? "flex" : "none" }}>
                                        <List<AgentDirectoryEntry>
                                          each={cardFiltered()}
                                          numColumns={columns()}
                                          estimatedItemSize={110}
                                          class="flex-1"
                                          contentClass="gap-3 px-6 pt-2 pb-6"
                                          testID="agents-list"
                                        >
                                          {(entry) => (
                                            <EntryCard
                                              text={text}
                                              entry={entry()}
                                              onOpen={(value) => void c.openPreview(value)}
                                              onClear={c.clearDanglingLink}
                                              cleanupBusy={c.cleanupBusy(entry())}
                                              cleanupDisabled={c.cleanupDisabled(entry())}
                                              leaving={cardsLeaving()}
                                            />
                                          )}
                                        </List>
                                      </View>
                                    </View>
                                  </View>
                                </View>
                              )}
                            </If>
                        }
                      >
                        {() => (
                          <EmptyState
                            icon={TriangleAlert}
                            title={text("workspace.projectUnavailableTitle")}
                            hint={text("workspace.projectUnavailable")}
                          >
                            <Button
                              label={text("agents.manage")}
                              icon={Bot}
                              variant="primary"
                              onPress={props.onManageAgents}
                              testID="workspace-manage-agents"
                            />
                          </EmptyState>
                        )}
                      </If>
                  }
                >
                  {() => (
                    <EmptyState
                      icon={Folder}
                      title={text("agents.projectNone")}
                    >
                      <Button
                        label={text("workspace.chooseProject")}
                        icon={Folder}
                        variant="primary"
                        onPress={() => void c.chooseProject()}
                        testID="workspace-choose-project"
                      />
                    </EmptyState>
                  )}
                </If>
            }
          >
            {() => (
                <EmptyState
                  icon={Bot}
                  title={text("agents.noneVisible")}
                >
                  <Button
                    label={text("agents.manage")}
                    icon={Bot}
                    variant="primary"
                    onPress={props.onManageAgents}
                    testID="agents-empty-manage"
                  />
                </EmptyState>
            )}
          </If>
        </View>
      </View>

      <Drawer
        open={c.drawerOpen()}
        title={text("agents.deploy.title", { name: c.targetName() })}
        subtitle={c.targetRoot() ?? undefined}
        closeLabel={text("common.close")}
        onClose={c.closeDrawer}
        onClosed={() => toastLayer?.set(false)}
        footer={
          <View class="flex-row items-center justify-between">
            <Label variant="caption" tone="muted">
              {text("agents.deploy.count", {
                deployed:
                  c.drawer()?.candidates.filter((candidate) => candidate.state === "deployed")
                    .length ?? 0,
                total: c.drawer()?.candidates.length ?? 0,
              })}
            </Label>
            <Button
              label={text("common.refresh")}
              icon={RefreshCw}
              size="sm"
              busy={c.drawerBusy()}
              onPress={c.refreshDrawer}
              testID="deploy-refresh"
            />
          </View>
        }
      >
        <View class="flex-1 gap-3">
          <DrawerToasts store={props.store}>
            <TextField
              icon={Search}
              value={c.drawerQuery()}
              placeholder={text("common.searchSkills")}
              clearLabel={text("common.clear")}
              onChange={(value) => c.drawerQuery.set(value)}
              testID="deploy-search"
            />
          </DrawerToasts>

          <If when={c.drawer() === null && c.drawerError() === null}>
            {() => <LoadingState label={text("common.loading")} />}
          </If>
          <If when={c.drawerError()}>
            {(error) => <Banner tone="danger" message={props.store.errorText(error())} />}
          </If>

          <If when={c.pendingInspection().notes.length > 0}>
            {() => (
              <Banner
                tone={c.pendingInspection().paused ? "warning" : "info"}
                message={`${text(
                  c.pendingInspection().paused
                    ? "agents.deploy.pausedBanner"
                    : "agents.deploy.notesBanner",
                )} ${c.pendingInspection().notes.join(" · ")}`}
              />
            )}
          </If>
          <If when={c.pendingError()}>
            {(error) => <Banner tone="danger" message={props.store.errorText(error())} />}
          </If>

          <If when={c.drawer() !== null && c.drawer()?.candidates.length === 0}>
            {() => (
              <EmptyState
                icon={Package}
                title={text("common.noSkills")}
                hint={text("agents.deploy.emptyHint")}
              />
            )}
          </If>

          <If
            when={
              (c.drawer()?.candidates.length ?? 0) > 0 && c.deployFiltered().length === 0
            }
          >
            {() => <EmptyState icon={SearchX} title={text("common.noMatches")} />}
          </If>

          <View class="min-h-0 flex-1" style={{ display: c.deployRows().length > 0 ? "flex" : "none" }}>
              <List<DeploymentRowView>
                each={c.deployRows()}
                estimatedItemSize={54}
                class="flex-1"
                contentClass="gap-0 pb-3"
                testID="deploy-list"
              >
                {(row) => (
                  <DeploymentRow
                    text={text}
                    row={row()}
                    onToggle={(candidate, next) => void c.toggleDeployment(candidate, next)}
                    onModeChange={(candidate, mode) => c.setDeploymentMode(candidate, mode)}
                  />
                )}
              </List>
          </View>

        </View>
      </Drawer>

      <AgentPreviewModal store={props.store} controller={c} />
    </Page>
  );
}
