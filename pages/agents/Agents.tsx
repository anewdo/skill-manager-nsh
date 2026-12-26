import { List, View, windowSize } from "nsh";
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
  DeployMode,
  DeploymentCandidate,
} from "../../lib/types";
import { gridColumnsFor } from "../../lib/window";
import type { AppStore, TextFn } from "../../store";
import { Toasts } from "../../shell/Toasts";
import { createAgentsController } from "./controller";
import type { DeploymentRowView } from "./deployment";
import { AgentPreviewModal } from "./components/AgentPreviewModal";

const managedSourceKeys: Record<AgentManagedSource, MessageKey> = {
  skills_sh: "agents.badge.skillsSh",
  import: "agents.badge.import",
};

const deployModes: readonly DeployMode[] = ["link", "copy"];

const deployModeKeys: Record<DeployMode, MessageKey> = {
  link: "agents.deploy.mode.link",
  copy: "agents.deploy.mode.copy",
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

/** The read-only view of the Agent chosen in the sidebar. */
export function AgentsPage(props: { store: AppStore; onManageAgents: () => void }) {
  const text = props.store.text;
  const c = createAgentsController(props.store);
  const columns = () => gridColumnsFor(windowSize().width);

  return (
    <Page>
      <If when={c.agent() === null}>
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

      <If when={c.agent()}>
        {(agent) => (
          <View class="flex-1">
            <PageHeader
              title={agent().display_name}
              leading={<AgentBrand agentKey={agent().key} size={40} />}
            >
              <Badge
                label={agent().detected ? text("agents.detected") : text("agents.notDetected")}
                tone={agent().detected ? "success" : "neutral"}
              />
              <Button
                label={text("agents.deploy.addSkill")}
                icon="plus"
                variant="primary"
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
            </PageHeader>
            <View class="flex-col items-start gap-1 px-6 pb-3">
              <Label variant="caption" tone="muted" selectable>
                {`${text("agents.skillsPath")}: ${agent().skills_path}`}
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

            <If when={agent().deploy_notes.length > 0}>
              {() => (
                <View class="pb-3">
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

            <Toolbar>
              <TextField
                class="w-[260px]"
                icon="search"
                value={c.query()}
                placeholder={text("agents.searchPlaceholder")}
                clearLabel={text("common.clear")}
                onChange={(value) => c.query.set(value)}
                testID="agents-search"
              />
              <View class="flex-1" />
              <Label variant="caption" tone="muted">
                {text("agents.entryCount", { count: c.entries().length })}
              </Label>
            </Toolbar>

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
