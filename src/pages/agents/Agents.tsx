import { computed, List, Scroll, View, windowSize } from "nsh";
import { AgentBrand } from "../../components/agent-brand";
import { Icon, type IconName } from "../../components/icon";
import {
  Badge,
  Banner,
  Button,
  Card,
  Drawer,
  EmptyState,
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
  Toolbar,
} from "../../components/ui";
import type { MessageKey } from "../../i18n";
import { deployReasonKey } from "../../lib/deploy";
import type {
  AgentDirectoryEntry,
  AgentEntryKind,
  AgentManagedSource,
  AgentSummary,
  DeployMode,
  DeployScope,
  DeploymentCandidate,
} from "../../lib/types";
import { gridColumnsFor } from "../../lib/window";
import type { AppStore, TextFn } from "../../store";
import { Toasts } from "../../shell/Toasts";
import { createAgentsController } from "./controller";
import type { DeploymentRowView } from "./deployment";
import { AgentPreviewModal } from "./components/AgentPreviewModal";
import { ProjectSelect } from "./components/ProjectSelect";

const managedSourceKeys: Record<AgentManagedSource, MessageKey> = {
  skills_sh: "agents.badge.skillsSh",
  import: "agents.badge.import",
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

const kindIcons: Record<AgentEntryKind, IconName> = {
  skill: "package",
  library_link: "link",
  external_link: "link",
  dangling_link: "link",
  file: "file",
  error: "warning",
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

/** One directory entry: a read-only card; skills and links open a SKILL.md preview. */
function EntryCard(props: {
  text: TextFn;
  entry: AgentDirectoryEntry;
  onOpen: (entry: AgentDirectoryEntry) => void;
}) {
  return (
    <Card
      class="min-h-[110px] flex-1 gap-1 px-4 py-2.5"
      interactive
      onPress={props.entry.previewable ? () => props.onOpen(props.entry) : undefined}
      testID={`agent-entry-${props.entry.name}`}
    >
      <Label lines={1}>{props.entry.display_name ?? props.entry.name}</Label>
      {/* The description takes two lines and is cut with an ellipsis past them. */}
      <Label variant="caption" tone="muted" lines={2}>
        {props.entry.description ?? "\u00A0"}
      </Label>
      <View class="flex-1" />
      {/* What the entry is, and whether the app deployed it, at the lower corner. */}
      <View class="flex-row items-center gap-1.5">
        <View class="flex-1" />
        <Icon
          name={kindIcons[props.entry.kind]}
          size={12}
          color={kindIconColor(props.entry.kind)}
        />
        <Badge
          label={
            props.entry.managed
              ? props.text(managedSourceKeys[props.entry.managed_source ?? "import"])
              : props.text("agents.local")
          }
          tone={props.entry.managed ? "success" : "neutral"}
          dot
        />
      </View>
    </Card>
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
    if (current.state === "deployed" && current.detail !== undefined) {
      switch (current.detail) {
        case "deployment_missing":
          return props.text("agents.deploy.anomalyMissing");
        case "entry_differs":
          return props.text("agents.deploy.anomalyDiffers");
        case "skill_files_missing":
          return props.text("agents.deploy.anomalySkillMissing");
        default:
          return props.text("agents.deploy.anomaly");
      }
    }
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
              tone={reason() !== null ? "warning" : "muted"}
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

/** The page's left column: every visible Agent by logo and name. */
function AgentList(props: {
  store: AppStore;
  agents: () => readonly AgentSummary[];
}) {
  const text = props.store.text;
  const agents = props.agents;
  return (
    <View class="w-[180px] shrink-0 border-r border-border" testID="workspace-agents">
      <Scroll class="min-h-0 flex-1" contentClass="gap-0.5 px-3 py-2">
        <NavList>
          <Each of={agents()} key={(agent) => agent.key}>
            {(agent) => {
              const selected = () => props.store.selectedAgentKey() === agent().key;
              return (
                <NavRow
                  selected={selected()}
                  onPress={() => props.store.selectAgent(agent().key)}
                  label={agent().display_name}
                  leading={<AgentBrand agentKey={agent().key} size={20} />}
                  class="px-3 py-1.5"
                  testID={`workspace-agent-${agent().key}`}
                />
              );
            }}
          </Each>
        </NavList>
        <If when={agents().length === 0}>
          {() => (
            <View class="gap-0.5 px-3 py-2">
              <Label variant="caption" tone="muted">
                {text("agents.noneVisible")}
              </Label>
              <Label variant="caption" tone="muted">
                {text("agents.noneVisibleHint")}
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
  const columns = () => gridColumnsFor(windowSize().width);
  const visibleAgents = computed(() =>
    props.store.agents().filter((agent) => agent.visible),
  );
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

  return (
    <Page>
      <PageHeader title={text("workspace.title")} />
      <View class="flex-col items-start gap-1 px-6 pb-3">
        <Label variant="caption" tone="muted" selectable testID="workspace-path">
          {`${text("workspace.path")}: ${pathText()}`}
        </Label>
        <If when={c.snapshot()}>
          {() => (
            <Label variant="caption" tone="muted" testID="agents-skill-summary">
              {text("agents.skillSummary", {
                managed: c.skillSummary().managed,
                total: c.skillSummary().total,
              })}
            </Label>
          )}
        </If>
      </View>

      <Toolbar>
        <Segmented
          options={scopes}
          value={c.scope()}
          size="md"
          label={(option) => text(scopeKeys[option])}
          onChange={c.scope.set}
          testID="workspace-scope"
        />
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
              label={text("workspace.projectSelectLabel")}
              onSelect={c.useProject}
              onChooseProject={() => void c.chooseProject()}
              onRemove={c.removeProject}
              testID="workspace-project-picker"
            />
          )}
        </If>
        <View class="flex-1" />
        <TextField
          class="w-[240px]"
          icon="search"
          value={c.query()}
          placeholder={text("agents.searchPlaceholder")}
          clearLabel={text("common.clear")}
          onChange={(value) => c.query.set(value)}
          testID="agents-search"
        />
        <Button
          label={text("agents.deploy.addSkill")}
          icon="plus"
          variant="primary"
          disabled={c.targetRoot() === null}
          onPress={c.openDrawer}
          testID="agents-deploy-open"
        />
        <Button
          label={text("agents.refresh")}
          icon="refresh"
          busy={c.busy()}
          onPress={c.refresh}
          testID="agents-refresh"
        />
      </Toolbar>

      <View class="min-h-0 flex-1 flex-row">
        <AgentList store={props.store} agents={visibleAgents} />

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
                        <If when={c.agent()}>
                          {(agent) => (
                            <View class="min-h-0 flex-1">
                              <If when={agent().deploy_notes.length > 0}>
                                {() => (
                                  <View class="pt-2 pb-3">
                                    <Notices>
                                      <Banner
                                        tone={agent().deploy_paused ? "warning" : "info"}
                                        message={`${text(
                                          agent().deploy_paused
                                            ? "agents.deploy.pausedBanner"
                                            : "agents.deploy.notesBanner",
                                        )} ${agent().deploy_notes.join(" · ")}`}
                                      />
                                    </Notices>
                                  </View>
                                )}
                              </If>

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
                                            icon={item().enabled ? "check" : "layers"}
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

                                  <If when={c.snapshot()?.error ?? null}>
                                    {(error) => (
                                      <View class="pb-3">
                                        <Notices>
                                          <Banner
                                            tone="danger"
                                            message={`${text("agents.error")}: ${props.store.errorText(error())}`}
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

                                  <If when={c.snapshot() === null}>
                                    {() => <SkeletonCards columns={columns()} />}
                                  </If>

                                  <If when={c.snapshot()?.exists === false}>
                                    {() => (
                                      <EmptyState
                                        icon="folder"
                                        title={text("agents.empty")}
                                        hint={text("agents.emptyHint", { name: agent().display_name })}
                                      />
                                    )}
                                  </If>

                                  <If when={c.snapshot()?.exists === true && c.entries().length === 0}>
                                    {() => (
                                      <EmptyState
                                        icon="folder"
                                        title={text("agents.noEntries")}
                                        hint={text("agents.noEntriesHint")}
                                      />
                                    )}
                                  </If>

                                  <If when={c.entries().length > 0 && c.filtered().length === 0}>
                                    {() => <EmptyState icon="searchX" title={text("agents.searchEmpty")} />}
                                  </If>

                                  <If when={c.filtered().length > 0}>
                                    {() => (
                                      <List<AgentDirectoryEntry>
                                        each={c.filtered()}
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
                                          />
                                        )}
                                      </List>
                                    )}
                                  </If>
                                </View>
                              )}
                            </If>
                        }
                      >
                        {() => (
                          <EmptyState
                            icon="warning"
                            title={text("workspace.projectUnavailableTitle")}
                            hint={text("workspace.projectUnavailable")}
                          >
                            <Button
                              label={text("workspace.manageAgents")}
                              icon="bot"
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
                      icon="folder"
                      title={text("workspace.chooseProject")}
                      hint={text("workspace.noProjectHint")}
                    >
                      <Button
                        label={text("workspace.chooseProject")}
                        icon="folder"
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
                  icon="bot"
                  title={text("agents.noneVisible")}
                  hint={text("agents.noneVisibleHint")}
                >
                  <Button
                    label={text("agents.manage")}
                    icon="bot"
                    variant="primary"
                    onPress={props.onManageAgents}
                    testID="agents-empty-manage"
                  />
                </EmptyState>
            )}
          </If>
        </View>
      </View>

      <If when={!c.drawerOpen()}>
        {() => <Toasts store={props.store} placement="bottomRight" />}
      </If>
      <Drawer
        open={c.drawerOpen()}
        title={text("agents.deploy.title", { name: c.agent()?.display_name ?? "" })}
        subtitle={c.drawer()?.root_path}
        closeLabel={text("agents.deploy.close")}
        onClose={c.closeDrawer}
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
              label={text("agents.refresh")}
              icon="refresh"
              size="sm"
              busy={c.drawerBusy()}
              onPress={c.refreshDrawer}
              testID="deploy-refresh"
            />
          </View>
        }
      >
        <View class="flex-1 gap-3">
          <TextField
            icon="search"
            value={c.drawerQuery()}
            placeholder={text("agents.deploy.searchPlaceholder")}
            clearLabel={text("common.clear")}
            onChange={(value) => c.drawerQuery.set(value)}
            testID="deploy-search"
          />

          <If when={c.drawer() === null}>
            {() => <LoadingState label={text("agents.scanning")} />}
          </If>

          <If when={(c.drawer()?.notes.length ?? 0) > 0}>
            {() => (
              <Banner
                tone={c.drawer()?.paused === true ? "warning" : "info"}
                message={`${text(
                  c.drawer()?.paused === true
                    ? "agents.deploy.pausedBanner"
                    : "agents.deploy.notesBanner",
                )} ${(c.drawer()?.notes ?? []).join(" · ")}`}
              />
            )}
          </If>

          <If when={c.drawer() !== null && c.drawer()?.candidates.length === 0}>
            {() => (
              <EmptyState
                icon="package"
                title={text("agents.deploy.empty")}
                hint={text("agents.deploy.emptyHint")}
              />
            )}
          </If>

          <If
            when={
              (c.drawer()?.candidates.length ?? 0) > 0 && c.deployFiltered().length === 0
            }
          >
            {() => <EmptyState icon="searchX" title={text("agents.deploy.searchEmpty")} />}
          </If>

          <If when={c.deployRows().length > 0}>
            {() => (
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
            )}
          </If>

          <If when={c.drawerOpen()}>
            {() => <Toasts store={props.store} placement="topCenter" />}
          </If>
        </View>
      </Drawer>

      <AgentPreviewModal store={props.store} controller={c} />
    </Page>
  );
}
