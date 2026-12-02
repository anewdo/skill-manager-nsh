import { List, View, windowSize } from "nsh";
import { AgentBrand } from "../../components/agent-brand";
import { Icon, type IconName } from "../../components/icon";
import {
  Badge,
  Banner,
  Button,
  Card,
  EmptyState,
  Label,
  LoadingState,
  Notices,
  Page,
  PageHeader,
  TextField,
  Toolbar,
} from "../../components/ui";
import type { AgentDirectoryEntry, AgentEntryKind } from "../../lib/types";
import { gridColumnsFor } from "../../lib/window";
import type { AppStore, TextFn } from "../../store";
import { createAgentsController } from "./controller";
import { AgentPreviewModal } from "./components/AgentPreviewModal";

const kindIcons: Record<AgentEntryKind, IconName> = {
  skill: "package",
  library_link: "link",
  external_link: "link",
  dangling_link: "link",
  folder: "folder",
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
        {/* A nested Skill's place in its wrapper folder, on the same line. */}
        <View class="flex-1">
          <If when={props.entry.relative_path}>
            {(relativePath) => (
              <Label variant="caption" tone="muted" lines={1}>
                {relativePath()}
              </Label>
            )}
          </If>
        </View>
        <Icon
          name={kindIcons[props.entry.kind]}
          size={12}
          color={kindIconColor(props.entry.kind)}
        />
        <Badge
          label={props.entry.managed ? props.text("agents.managed") : props.text("agents.local")}
          tone={props.entry.managed ? "success" : "neutral"}
        />
      </View>
    </Card>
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
                label={text("agents.refresh")}
                icon="refresh"
                busy={c.busy()}
                onPress={c.refresh}
                testID="agents-refresh"
              />
            </PageHeader>
            <View class="px-6 pb-3">
              <Label variant="caption" tone="muted" selectable>
                {`${text("agents.skillsPath")}: ${agent().skills_path}`}
              </Label>
            </View>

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
                      })}: ${c.snapshot()?.issues[0]?.path ?? ""} — ${
                        c.snapshot()?.issues[0]?.message ?? ""
                      }`}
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
              {() => <LoadingState label={text("agents.scanning")} />}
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
                  contentClass="gap-3 px-6 pb-6"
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
      <AgentPreviewModal store={props.store} controller={c} />
    </Page>
  );
}
