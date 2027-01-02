import { List, View, windowSize } from "nsh";
import { Layers, Package, Plus, Search, SearchX } from "nsh-icon-lucide";
import { PresetRefreshNotice } from "../../components/preset-refresh-notice";
import {
  Badge,
  Button,
  Drawer,
  EmptyState,
  Icon,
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
import { DrawerToastLayer, DrawerToasts } from "../../shell/Toasts";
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
        <Label lines={1}>{props.row.skill.displayName}</Label>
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
        label={props.row.skill.displayName}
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
  const toastLayer = DrawerToastLayer();
  const openDrawer = () => {
    c.openDrawer();
    if (c.drawerOpen()) toastLayer?.set(true);
  };
  const columns = () => gridColumnsFor(windowSize().width);

  return (
    <Page>
      <If when={c.preset() === null}>
        {() => (
          <EmptyState
            icon={Layers}
            title={text("presets.empty")}
            hint={text("presets.noneHint")}
          />
        )}
      </If>

      <If when={c.preset()}>
        {(preset) => (
          <View class="flex-1">
            <PageHeader
              title={preset().name}
              subtitle={text("presets.syncHint")}
              leading={<Icon icon={Layers} size={28} color="primary" />}
            >
              <Badge
                label={text("presets.subtitle", { count: c.memberCount() })}
                tone="neutral"
              />
              <Button
                label={text("presets.addSkill")}
                icon={Plus}
                variant="primary"
                onPress={openDrawer}
                testID="preset-add-skill"
              />
            </PageHeader>

            <View class="px-6">
              <PresetRefreshNotice store={props.store} failed={c.refreshFailed()} />
            </View>

            <Toolbar>
              <TextField
                class="w-[260px]"
                icon={Search}
                value={c.query()}
                placeholder={text("common.searchSkills")}
                clearLabel={text("common.clear")}
                onChange={(value) => c.query.set(value)}
                testID="preset-search"
              />
            </Toolbar>

            <If when={c.members().length === 0}>
              {() => (
                <EmptyState icon={Package} title={text("common.noSkills")}>
                  <Button
                    label={text("presets.addSkill")}
                    icon={Plus}
                    variant="primary"
                    onPress={openDrawer}
                    testID="preset-empty-add-skill"
                  />
                </EmptyState>
              )}
            </If>

            <If when={c.members().length > 0 && c.filtered().length === 0}>
              {() => (
                <EmptyState icon={SearchX} title={text("common.noMatches")} />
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

      <Drawer
        open={c.drawerOpen()}
        title={text("agents.deploy.title", { name: c.preset()?.name ?? "" })}
        closeLabel={text("common.close")}
        onClose={c.closeDrawer}
        onClosed={() => toastLayer?.set(false)}
      >
        <View class="flex-1 gap-3">
          <PresetRefreshNotice store={props.store} failed={c.refreshFailed()} />
          <DrawerToasts store={props.store}>
            <TextField
              icon={Search}
              value={c.drawerQuery()}
              placeholder={text("common.searchSkills")}
              clearLabel={text("common.clear")}
              onChange={(value) => c.drawerQuery.set(value)}
              testID="preset-drawer-search"
            />
          </DrawerToasts>

          <If when={c.libraryCount() === 0}>
            {() => (
              <EmptyState
                icon={Package}
                title={text("common.noSkills")}
                hint={text("agents.deploy.emptyHint")}
              />
            )}
          </If>

          <If
            when={c.libraryCount() > 0 && c.drawerSkills().length === 0}
          >
            {() => (
              <EmptyState icon={SearchX} title={text("common.noMatches")} />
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

        </View>
      </Drawer>

      <PresetPreviewModal store={props.store} controller={c} />
    </Page>
  );
}
