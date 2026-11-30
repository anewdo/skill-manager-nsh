import { Scroll, View } from "nsh";
import { AgentBrand } from "../components/agent-brand";
import { Button, Label, Modal, Switch } from "../components/ui";
import type { AppStore } from "../store";

/**
 * Chooses which Agents the sidebar lists. The switches change only that
 * display preference; each Agent keeps its own enablement and records.
 */
export function AgentsManagerModal(props: { store: AppStore }) {
  const text = props.store.text;
  return (
    <Modal
      open={props.store.agentManagerOpen()}
      title={text("agents.manageTitle")}
      subtitle={text("agents.manageHint")}
      size="sm"
      closeLabel={text("common.close")}
      onClose={props.store.closeAgentManager}
      footer={
        <Button
          label={text("agents.manageDone")}
          variant="primary"
          onPress={props.store.closeAgentManager}
          testID="agents-manage-done"
        />
      }
    >
      <View class="flex-row items-center gap-1 pb-2">
        <Button
          label={text("agents.selectAll")}
          variant="ghost"
          size="sm"
          onPress={() => void props.store.setAllAgentsVisible(true)}
          testID="agents-select-all"
        />
        <Button
          label={text("agents.selectNone")}
          variant="ghost"
          size="sm"
          onPress={() => void props.store.setAllAgentsVisible(false)}
          testID="agents-select-none"
        />
      </View>
      <Scroll class="max-h-[420px]">
        <View class="gap-1">
          <Each of={props.store.agents()} key={(agent) => agent.key}>
            {(agent) => (
              <View
                class="flex-row items-center gap-3 rounded-md px-2 py-2"
                testID={`agents-manage-${agent().key}`}
              >
                <AgentBrand agentKey={agent().key} size={24} />
                <Label class="flex-1" lines={1}>
                  {agent().display_name}
                </Label>
                <Switch
                  checked={agent().visible}
                  disabled={props.store.agentVisibilityPending().has(agent().key)}
                  label={agent().display_name}
                  onChange={(visible) =>
                    void props.store.setAgentVisible(agent().key, visible)
                  }
                  testID={`agents-visible-${agent().key}`}
                />
              </View>
            )}
          </Each>
        </View>
      </Scroll>
    </Modal>
  );
}
