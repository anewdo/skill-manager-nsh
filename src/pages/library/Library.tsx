import { effect, List, untracked, View, windowSize } from "nsh";
import { Check, CircleCheck, Package, RefreshCw, Search, SearchX, Store, Trash, X } from "nsh-icon-lucide";
import {
  Banner,
  Button,
  Checkbox,
  EmptyState,
  IconButton,
  Label,
  Notices,
  Page,
  PageHeader,
  Segmented,
  TextField,
  Toolbar,
} from "../../components/ui";
import type { InstalledSkill } from "../../lib/types";
import type { AppStore } from "../../store";
import { LibraryDialogs } from "./components/LibraryDialogs";
import { SkillPreviewModal } from "./components/SkillPreviewModal";
import { SkillCard, SkillListRow, type SkillItemProps } from "./components/SkillItem";
import { SkillStatusModal } from "./components/SkillStatusModal";
import { createLibraryController } from "./controller";
import { filterKeys, viewModeKeys } from "./labels";
import { cardColumnsFor, statusFilters, viewModes } from "./model";

export interface LibraryPageProps {
  store: AppStore;
  onOpenMarketplace: () => void;
  focusSkillId?: string | null;
  onFocusHandled?: () => void;
}

export function LibraryPage(props: LibraryPageProps) {
  const text = props.store.text;
  const c = createLibraryController(props.store);
  effect(() => {
    const id = props.focusSkillId;
    if (!id) return;
    const skill = props.store.skills().find((skill) => skill.id === id);
    if (skill !== undefined) {
      untracked(() => {
        c.openPreview(skill);
        props.onFocusHandled?.();
      });
    }
  });

  /** What every item gets besides its skill and whether it is selected. */
  const itemProps: Omit<
    SkillItemProps,
    "skill" | "selected" | "selecting" | "busy" | "updating" | "checking" | "description" | "deployed"
  > = {
    text,
    onToggle: (skill, checked) => c.toggle(skill.id, checked),
    onDetail: c.openPreview,
    onStatus: c.openStatus,
    onCheck: c.checkOne,
    onRename: c.openRename,
    onUpdate: c.requestUpdate,
    onDelete: (skill) => c.requestDelete([skill.id]),
  };

  return (
    <Page>
      <PageHeader title={text("nav.library")}>
        <TextField
          class="w-[260px]"
          icon={Search}
          value={c.query()}
          placeholder={text("common.searchSkills")}
          clearLabel={text("common.clear")}
          onChange={(value) => c.query.set(value)}
          testID="library-search"
        />
        <Button
          label={text("library.refreshLocal")}
          icon={RefreshCw}
          variant="secondary"
          busy={props.store.libraryRefreshing()}
          disabled={c.busy() || props.store.libraryRefreshing()}
          onPress={() => void props.store.refreshLibrary()}
          testID="library-refresh-local"
        />
        <Button
          label={text("library.checkAll")}
          busy={c.checking()}
          disabled={c.checksBlocked() || c.skills().length === 0}
          onPress={c.checkAll}
          testID="library-check-all"
        />
      </PageHeader>

      <Toolbar>
        <If
          when={c.selecting()}
          else={
            <Segmented
              options={statusFilters}
              value={c.filter()}
              label={(option) => `${text(filterKeys[option])} ${c.counts()[option]}`}
              onChange={(value) => c.filter.set(value)}
              testID="library-filter"
            />
          }
        >
          {() => (
            <View class="flex-row items-center gap-2">
              <Checkbox
                checked={c.allFilteredSelected()}
                indeterminate={c.someFilteredSelected()}
                disabled={c.busy() || c.filtered().length === 0}
                label={text("common.selectAll")}
                onChange={c.toggleAll}
                testID="library-select-all"
              />
              <Label tone="muted">
                {text("library.selectedCount", { count: c.selected().length })}
              </Label>
              <IconButton
                icon={X}
                label={text("library.clearSelection")}
                disabled={c.selected().length === 0}
                onPress={c.clearSelection}
              />
              <Button
                label={text("library.deleteSelected", { count: c.selected().length })}
                icon={Trash}
                variant="danger"
                size="sm"
                disabled={c.selectedBusy() || c.selected().length === 0}
                onPress={() => c.requestDelete(c.selected().map((skill) => skill.id))}
                testID="library-delete-selected"
              />
            </View>
          )}
        </If>
        <View class="flex-1" />
        <Button
          label={c.selecting() ? text("library.selectDone") : text("library.select")}
          icon={c.selecting() ? Check : CircleCheck}
          variant={c.selecting() ? "soft" : "secondary"}
          size="sm"
          disabled={c.skills().length === 0}
          onPress={c.toggleSelecting}
          testID="library-select-mode"
        />
        <Segmented
          options={viewModes}
          value={c.view()}
          label={(option) => text(viewModeKeys[option])}
          onChange={(value) => c.view.set(value)}
          testID="library-view"
        />
      </Toolbar>

      <If when={props.store.skillsError()}>
        {(error) => (
          <View class="pb-3">
            <Notices>
              <Banner tone="danger" message={props.store.errorText(error())}>
                <Button
                  label={text("common.retry")}
                  variant="ghost"
                  size="sm"
                  onPress={() => void props.store.refreshLibrary()}
                />
              </Banner>
            </Notices>
          </View>
        )}
      </If>

      <If when={c.skills().length === 0 && props.store.skillsError() === null}>
        {() => (
          <EmptyState icon={Package} title={text("common.noSkills")}>
            <Button
              label={text("library.openMarketplace")}
              icon={Store}
              variant="primary"
              onPress={props.onOpenMarketplace}
              testID="library-open-marketplace"
            />
          </EmptyState>
        )}
      </If>

      <If when={c.skills().length > 0 && c.filtered().length === 0}>
        {() => <EmptyState icon={SearchX} title={text("common.noMatches")} />}
      </If>

      <If when={c.filtered().length > 0 && c.view() === "list"}>
        {() => (
          <List<InstalledSkill>
            each={c.filtered()}
            estimatedItemSize={76}
            class="flex-1"
            contentClass="gap-2 px-6 pt-2 pb-6"
            testID="library-list"
          >
            {(skill) => (
              <SkillListRow
                {...itemProps}
                skill={skill()}
                selected={c.selectedIds().has(skill().id)}
                selecting={c.selecting()}
                busy={c.skillBusy(skill().id)}
                updating={c.updatingSkillIds().has(skill().id)}
                checking={c.checkingIds().has(skill().id)}
                description={props.store.descriptions()[skill().id] ?? null}
                deployed={props.store.deployments()[skill().id] ?? []}
              />
            )}
          </List>
        )}
      </If>

      <If when={c.filtered().length > 0 && c.view() === "card"}>
        {() => (
          <List<InstalledSkill>
            each={c.filtered()}
            numColumns={cardColumnsFor(windowSize().width)}
            estimatedItemSize={172}
            class="flex-1"
            contentClass="gap-3 px-6 pt-2 pb-6"
            testID="library-grid"
          >
            {(skill) => (
              <SkillCard
                {...itemProps}
                skill={skill()}
                selected={c.selectedIds().has(skill().id)}
                selecting={c.selecting()}
                busy={c.skillBusy(skill().id)}
                updating={c.updatingSkillIds().has(skill().id)}
                checking={c.checkingIds().has(skill().id)}
                description={props.store.descriptions()[skill().id] ?? null}
                deployed={props.store.deployments()[skill().id] ?? []}
              />
            )}
          </List>
        )}
      </If>

      <SkillPreviewModal store={props.store} controller={c} />
      <SkillStatusModal store={props.store} controller={c} />
      <LibraryDialogs store={props.store} controller={c} />
    </Page>
  );
}
