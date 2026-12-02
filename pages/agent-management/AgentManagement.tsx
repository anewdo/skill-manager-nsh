import { computed, List, View, windowSize } from "nsh";
import { AgentBrand } from "../../components/agent-brand";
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
  Switch,
  Toolbar,
} from "../../components/ui";
import type { AgentSummary } from "../../lib/types";
import type { AppStore } from "../../store";
import { createAgentManagementController } from "./controller";

/** The sidebar and the page's side paddings, which a card's grid does not have. */
const PAGE_INSET = 248;
/** The narrowest a card may be before the grid drops to fewer columns. */
const CARD_MIN_WIDTH = 420;

/** One Agent, the directory it contributes, and the switch that lists it. */
function AgentCard(props: { store: AppStore; agent: AgentSummary; path: string }) {
  const text = props.store.text;
  return (
    <Card class="gap-2 px-4 py-3" testID={`agent-manage-${props.agent.key}`}>
      <View class="flex-row items-center gap-3">
        <AgentBrand agentKey={props.agent.key} size={32} />
        <View class="flex-1 gap-1">
          <View class="flex-row items-center gap-2">
            <Label lines={1}>{props.agent.display_name}</Label>
            <Badge
              label={
                props.agent.detected ? text("agents.detected") : text("agents.notDetected")
              }
              tone={props.agent.detected ? "success" : "neutral"}
            />
          </View>
          <Label variant="caption" tone="muted" lines={1}>
            {props.path}
          </Label>
        </View>
        <View class="items-end gap-1">
          <Switch
            checked={props.agent.visible}
            disabled={props.store.agentVisibilityPending().has(props.agent.key)}
            label={props.agent.display_name}
            onChange={(visible) => void props.store.setAgentVisible(props.agent.key, visible)}
            testID={`agent-manage-visible-${props.agent.key}`}
          />
          <Label variant="caption" tone="muted">
            {text("agents.showInSidebar")}
          </Label>
        </View>
      </View>
    </Card>
  );
}

/**
 * Every Agent the app knows, with the display preference that the sidebar's
 * workspace section reads. Hiding one changes only that navigation.
 */
export function AgentManagementPage(props: { store: AppStore }) {
  const text = props.store.text;
  const c = createAgentManagementController();
  const columns = () =>
    Math.max(1, Math.floor((windowSize().width - PAGE_INSET) / CARD_MIN_WIDTH));
  const shown = computed(() => props.store.agents().filter((agent) => agent.visible).length);

  return (
    <Page>
      <PageHeader title={text("agents.managementTitle")} />

      <Toolbar>
        <Label variant="caption" tone="muted">
          {text("agents.managementShown", {
            shown: shown(),
            total: props.store.agents().length,
          })}
        </Label>
        <View class="flex-1" />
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
          onPress={() => void props.store.refreshAgents()}
          testID="agent-management-refresh"
        />
      </Toolbar>

      <If when={props.store.agentsError()}>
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
            each={props.store.agents()}
            numColumns={columns()}
            estimatedItemSize={92}
            class="flex-1"
            contentClass="gap-3 px-6 pb-6"
            testID="agent-management-list"
          >
            {(agent) => (
              <AgentCard
                store={props.store}
                agent={agent()}
                path={c.pathLabel(agent().skills_path)}
              />
            )}
          </List>
        )}
      </If>
    </Page>
  );
}
