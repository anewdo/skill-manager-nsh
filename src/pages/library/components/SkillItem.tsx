import { View } from "nsh";
import { AgentBrand } from "../../../components/agent-brand";
import { Badge, Button, Card, Checkbox, IconButton, Label, ListRow } from "../../../components/ui";
import type { DeploymentAgent, InstalledSkill } from "../../../lib/types";
import type { TextFn } from "../../../store";
import { localStateKeys, localStateTone, updateStateKeys, updateStateTone } from "../labels";
import { hasRemoteSource, isUpdateAvailable, sourceLabel } from "../model";

export interface SkillItemProps {
  skill: InstalledSkill;
  selected: boolean;
  /** Multi-select mode: checkboxes show and pressing the item toggles selection. */
  selecting: boolean;
  /** A library operation runs: the actions that start another are off. */
  busy: boolean;
  /** This Skill's own update runs: its update button shows a spinner. */
  updating: boolean;
  /** This Skill's own update check runs: its check button shows a spinner. */
  checking: boolean;
  /** The description its SKILL.md declares; null when it has none to show. */
  description: string | null;
  /** The Agents this Skill is recorded as deployed to. */
  deployed: readonly DeploymentAgent[];
  text: TextFn;
  onToggle: (skill: InstalledSkill, checked: boolean) => void;
  onDetail: (skill: InstalledSkill) => void;
  onStatus: (skill: InstalledSkill) => void;
  onCheck: (skill: InstalledSkill) => void;
  onRename: (skill: InstalledSkill) => void;
  onUpdate: (skill: InstalledSkill) => void;
  onDelete: (skill: InstalledSkill) => void;
}

/** How many Agent marks an item shows before it counts the rest. */
const MAX_DEPLOYED_ICONS = 3;

/** The states worth a badge: what is wrong locally, and what the last update check found. */
function SkillBadges(props: { skill: InstalledSkill; text: TextFn }) {
  return (
    <View class="flex-row items-center gap-1">
      <If when={props.skill.local_state !== "clean" && props.skill.local_state !== "unknown"}>
        {() => (
          <Badge
            label={props.text(localStateKeys[props.skill.local_state])}
            tone={localStateTone[props.skill.local_state]}
            dot
          />
        )}
      </If>
      <If
        when={props.skill.update_state === "available" || props.skill.update_state === "check_failed"}
      >
        {() => (
          <Badge
            label={props.text(updateStateKeys[props.skill.update_state])}
            tone={updateStateTone[props.skill.update_state]}
            dot
          />
        )}
      </If>
    </View>
  );
}

/** The Agents a Skill is deployed to, as their marks; the rest are counted. */
function DeploymentIcons(props: { deployed: readonly DeploymentAgent[]; size?: number }) {
  const shown = () => props.deployed.slice(0, MAX_DEPLOYED_ICONS);
  const rest = () => props.deployed.length - shown().length;
  return (
    <If when={props.deployed.length > 0}>
      {() => (
        <View class="flex-row items-center gap-1">
          <Each of={shown()} key={(agent) => agent.key}>
            {(agent) => <AgentBrand agentKey={agent().key} size={props.size ?? 18} />}
          </Each>
          <If when={rest() > 0}>
            {() => (
              <Label variant="caption" tone="muted">
                {`+${rest()}`}
              </Label>
            )}
          </If>
        </View>
      )}
    </If>
  );
}

function SkillActions(props: SkillItemProps) {
  // A deployed Skill can still update and be deleted: links follow the library,
  // copies are refreshed, and deleting retracts the deployments. Renaming would
  // break the recorded directory name.
  const deployed = () => props.deployed.length > 0;
  return (
    <View class="flex-row items-center gap-1">
      <If when={isUpdateAvailable(props.skill)}>
        {() => (
          <Button
            label={props.text("library.update")}
            icon="update"
            size="sm"
            busy={props.updating}
            disabled={props.busy}
            onPress={() => props.onUpdate(props.skill)}
            testID={`library-update-${props.skill.display_name}`}
          />
        )}
      </If>
      <If when={hasRemoteSource(props.skill.source)}>
        {() => (
          <IconButton
            icon="refresh"
            label={props.text("library.checkOne")}
            busy={props.checking}
            disabled={props.busy}
            onPress={() => props.onCheck(props.skill)}
            testID={`library-check-${props.skill.display_name}`}
          />
        )}
      </If>
      <IconButton
        icon="info"
        label={props.text("library.detail.title")}
        disabled={props.busy}
        onPress={() => props.onStatus(props.skill)}
        testID={`library-status-${props.skill.display_name}`}
      />
      <IconButton
        icon="rename"
        label={props.text("library.rename")}
        disabled={props.busy || deployed()}
        onPress={() => props.onRename(props.skill)}
        testID={`library-rename-${props.skill.display_name}`}
      />
      <IconButton
        icon="trash"
        label={props.text("library.delete")}
        tone="danger"
        disabled={props.busy}
        onPress={() => props.onDelete(props.skill)}
        testID={`library-delete-${props.skill.display_name}`}
      />
    </View>
  );
}

function origin(skill: InstalledSkill, text: TextFn): string {
  return hasRemoteSource(skill.source) && skill.source !== null
    ? sourceLabel(skill.source)
    : text("library.source.local");
}

/** Pressing an item previews it, or toggles its selection in multi-select mode. */
function itemPress(props: SkillItemProps): (() => void) | undefined {
  if (props.selecting) {
    return props.busy ? undefined : () => props.onToggle(props.skill, !props.selected);
  }
  return () => props.onDetail(props.skill);
}

/** A skill as one line of the list view. */
export function SkillListRow(props: SkillItemProps) {
  return (
    <ListRow onPress={itemPress(props)} testID={`library-skill-${props.skill.display_name}`}>
      <If when={props.selecting}>
        {() => (
          <View style={{ pointerEvents: "none" }}>
            <Checkbox
              checked={props.selected}
              disabled={props.busy}
              label={props.skill.display_name}
              onChange={(checked) => props.onToggle(props.skill, checked)}
            />
          </View>
        )}
      </If>
      <View class="flex-1 gap-0.5" testID={`library-open-${props.skill.display_name}`}>
        <View class="flex-row items-center gap-2">
          <Label variant="strong" lines={1}>
            {props.skill.display_name}
          </Label>
          <SkillBadges skill={props.skill} text={props.text} />
        </View>
        <Label variant="caption" tone="muted" lines={1}>
          {props.description ?? origin(props.skill, props.text)}
        </Label>
        <If when={props.description}>
          {() => (
            <Label variant="caption" tone="muted" lines={1}>
              {origin(props.skill, props.text)}
            </Label>
          )}
        </If>
        <If when={props.skill.last_error}>
          {() => (
            <Label variant="caption" tone="danger" lines={2}>
              {props.text("library.lastCheckFailed")}
            </Label>
          )}
        </If>
      </View>
      <DeploymentIcons deployed={props.deployed} size={18} />
      <SkillActions {...props} />
    </ListRow>
  );
}

/** A skill as a card of the card view. */
export function SkillCard(props: SkillItemProps) {
  return (
    <Card
      class="flex-1 gap-2.5 p-4"
      onPress={itemPress(props)}
      testID={`library-skill-${props.skill.display_name}`}
    >
      <View class="flex-row items-start gap-2.5">
        <If when={props.selecting}>
          {() => (
            <View style={{ pointerEvents: "none" }}>
              <Checkbox
                checked={props.selected}
                disabled={props.busy}
                label={props.skill.display_name}
                onChange={(checked) => props.onToggle(props.skill, checked)}
              />
            </View>
          )}
        </If>
        <View class="flex-1 gap-1" testID={`library-open-${props.skill.display_name}`}>
          <Label variant="strong" lines={1}>
            {props.skill.display_name}
          </Label>
          <Label variant="caption" tone="muted" lines={1}>
            {origin(props.skill, props.text)}
          </Label>
        </View>
        <DeploymentIcons deployed={props.deployed} size={18} />
      </View>
      {/* The description holds two lines, so cards of one row stay one height. */}
      <Label tone="muted" lines={2} class="min-h-[40px]">
        {props.description ?? "\u00A0"}
      </Label>
      <If when={props.skill.last_error}>
        {() => (
          <Label variant="caption" tone="danger" lines={2}>
            {props.text("library.lastCheckFailed")}
          </Label>
        )}
      </If>
      <View class="flex-1" />
      <View class="flex-row items-center justify-between gap-2">
        <SkillBadges skill={props.skill} text={props.text} />
        <SkillActions {...props} />
      </View>
    </Card>
  );
}
