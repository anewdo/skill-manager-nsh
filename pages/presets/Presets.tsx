import { List, View, windowSize } from "nsh";
import { Icon } from "../../components/icon";
import {
  Badge,
  Button,
  Drawer,
  EmptyState,
  Label,
  Page,
  PageHeader,
  Switch,
  TextField,
  Toolbar,
} from "../../components/ui";
import type { InstalledSkill } from "../../lib/types";
import { gridColumnsFor } from "../../lib/window";
import type { AppStore } from "../../store";
import { Toasts } from "../../shell/Toasts";
import { createPresetsController } from "./controller";
import type { PresetDrawerRow } from "./model";
import { PresetPreviewModal } from "./components/PresetPreviewModal";
import { PresetSkillCard } from "./components/PresetSkillCard";

/** One library Skill in the add-to-Preset drawer. */
function PresetSkillRow(props: {
  row: PresetDrawerRow;
  description?: string;
  onToggle: (skill: InstalledSkill, next: boolean) => void;
}) {
  return (
    <View class="flex-row items-center gap-3 px-1 py-2.5">
      <View class="flex-1 gap-0.5">
        <Label lines={1}>{props.row.skill.display_name}</Label>
        <If when={props.description}>
          {(description) => (
            <Label variant="caption" tone="muted" lines={1}>
              {description()}
            </Label>
          )}
        </If>
      </View>
      <Switch
        checked={props.row.included}
        disabled={props.row.pending}
        size="sm"
        label={props.row.skill.display_name}
        onChange={(checked) => props.onToggle(props.row.skill, checked)}
        testID={`preset-skill-switch-${props.row.skill.id}`}
      />
    </View>
  );
}

/** The Preset chosen in the sidebar: its members and the library drawer. */
export function PresetsPage(props: { store: AppStore }) {
  const text = props.store.text;
  const c = createPresetsController(props.store);
  const columns = () => gridColumnsFor(windowSize().width);

  return (
    <Page>
      <If when={c.preset() === null}>
        {() => (
          <EmptyState
            icon="layers"
            title={text("presets.none")}
            hint={text("presets.noneHint")}
          />
        )}
      </If>

      <If when={c.preset()}>
        {(preset) => (
          <View class="flex-1">
            <PageHeader
              title={preset().name}
              leading={<Icon name="layers" size={28} color="primary" />}
            >
              <Badge
                label={text("presets.subtitle", { count: c.memberCount() })}
                tone="neutral"
              />
              <Button
                label={text("presets.addSkill")}
                icon="plus"
                variant="primary"
                onPress={c.openDrawer}
                testID="preset-add-skill"
              />
            </PageHeader>
            <View class="px-6 pb-3">
              <Label variant="caption" tone="muted">
                {text("presets.syncHint")}
              </Label>
            </View>

            <Toolbar>
              <TextField
                class="w-[260px]"
                icon="search"
                value={c.query()}
                placeholder={text("presets.searchPlaceholder")}
                clearLabel={text("common.clear")}
                onChange={(value) => c.query.set(value)}
                testID="preset-search"
              />
              <View class="flex-1" />
              <Label variant="caption" tone="muted">
                {text("presets.memberCount", { count: c.memberCount() })}
              </Label>
            </Toolbar>

            <If when={c.members().length === 0}>
              {() => (
                <EmptyState
                  icon="package"
                  title={text("presets.noMembers")}
                  hint={text("presets.noMembersHint")}
                >
                  <Button
                    label={text("presets.addSkill")}
                    icon="plus"
                    variant="primary"
                    onPress={c.openDrawer}
                    testID="preset-empty-add-skill"
                  />
                </EmptyState>
              )}
            </If>

            <If when={c.members().length > 0 && c.filtered().length === 0}>
              {() => (
                <EmptyState icon="searchX" title={text("presets.searchEmpty")} />
              )}
            </If>

            <If when={c.filtered().length > 0}>
              {() => (
                <List<InstalledSkill>
                  each={c.filtered()}
                  numColumns={columns()}
                  estimatedItemSize={110}
                  class="flex-1"
                  contentClass="gap-3 px-6 pt-2 pb-6"
                  testID="preset-list"
                >
                  {(skill) => (
                    <PresetSkillCard
                      text={text}
                      skill={skill()}
                      description={props.store.descriptions()[skill().id]}
                      onOpen={(value) => c.openPreview(value)}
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
        title={text("presets.drawerTitle", { name: c.preset()?.name ?? "" })}
        closeLabel={text("common.close")}
        onClose={c.closeDrawer}
      >
        <View class="flex-1 gap-3">
          <TextField
            icon="search"
            value={c.drawerQuery()}
            placeholder={text("presets.drawerSearchPlaceholder")}
            clearLabel={text("common.clear")}
            onChange={(value) => c.drawerQuery.set(value)}
            testID="preset-drawer-search"
          />

          <If when={c.libraryCount() === 0}>
            {() => (
              <EmptyState
                icon="package"
                title={text("presets.drawerEmpty")}
                hint={text("presets.drawerEmptyHint")}
              />
            )}
          </If>

          <If
            when={c.libraryCount() > 0 && c.drawerSkills().length === 0}
          >
            {() => (
              <EmptyState icon="searchX" title={text("presets.drawerSearchEmpty")} />
            )}
          </If>

          <If when={c.drawerRows().length > 0}>
            {() => (
              <List<PresetDrawerRow>
                each={c.drawerRows()}
                estimatedItemSize={54}
                class="flex-1"
                contentClass="gap-0 pb-3"
                testID="preset-drawer-list"
              >
                {(row) => (
                  <PresetSkillRow
                    row={row()}
                    description={props.store.descriptions()[row().skill.id]}
                    onToggle={(skill, next) => c.toggleMembership(skill, next)}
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

      <PresetPreviewModal store={props.store} controller={c} />
    </Page>
  );
}
