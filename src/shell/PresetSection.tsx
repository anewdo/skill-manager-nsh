import { Scroll, View } from "nsh";
import { Button as BaseButton, Collapsible, Tab, Tabs } from "nsh/base";
import { Icon } from "../components/icon";
import { Button, cx, IconButton, Label, Modal, TextField } from "../components/ui";
import type { AppStore } from "../store";
import { createPresetSidebarController } from "./preset-sidebar";
import type { PageId } from "./Sidebar";

const navHoverClass = "hover:bg-sidebar-accent/60";

const navLabelClass =
  "group-selected:font-medium group-selected:text-primary-foreground";

export interface PresetSectionProps {
  store: AppStore;
  current: PageId;
  onNavigate: (page: PageId) => void;
}

/** The sidebar's Presets group: dialog CRUD and the entry into the Presets page. */
export function PresetSection(props: PresetSectionProps) {
  const text = props.store.text;
  const controller = createPresetSidebarController(props.store);
  const collapsed = () => props.store.presetsCollapsed();
  const presets = () => props.store.presets();

  return (
    <View class="min-h-0 flex-1 pt-2" testID="presets-section">
      <Collapsible
        open={!collapsed()}
        class="min-h-0 flex-1"
        content={
          <View class="min-h-0 flex-1 gap-1">
            <Scroll class="min-h-0 flex-1">
              <View class="gap-1">
                <If when={presets().length > 0}>
                  {() => (
                    <Tabs class="flex-col gap-0.5">
                      <Each of={presets()} key={(preset) => preset.id}>
                        {(preset) => {
                          const selected = () =>
                            props.current === "presets" &&
                            props.store.selectedPresetId() === preset().id;
                          return (
                            <View
                              class={cx(
                                "group w-full flex-row items-center gap-0.5 rounded-(--radius-md) pr-1.5",
                                selected() ? "bg-primary shadow-pill" : navHoverClass,
                              )}
                            >
                              <Tab
                                selected={selected()}
                                onPress={() => {
                                  props.store.selectPreset(preset().id);
                                  props.onNavigate("presets");
                                }}
                                class="group min-w-0 flex-1 flex-row items-center rounded-(--radius-md) px-3 py-1.5"
                                testID={`nav-preset-${preset().id}`}
                              >
                                <Label
                                  lines={1}
                                  tone="muted"
                                  class={cx("flex-1", navLabelClass)}
                                >
                                  {preset().name}
                                </Label>
                              </Tab>
                              <View class="flex-row items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
                                <IconButton
                                  icon="rename"
                                  label={text("presets.rename")}
                                  size="sm"
                                  onPress={() => controller.startRename(preset())}
                                  testID={`preset-rename-${preset().id}`}
                                />
                                <IconButton
                                  icon="trash"
                                  label={text("presets.delete")}
                                  tone="danger"
                                  size="sm"
                                  onPress={() => controller.requestDelete(preset())}
                                  testID={`preset-delete-${preset().id}`}
                                />
                              </View>
                            </View>
                          );
                        }}
                      </Each>
                    </Tabs>
                  )}
                </If>

                <If when={presets().length === 0}>
                  {() => (
                    <View class="gap-0.5 px-3 py-2">
                      <Label variant="caption" tone="muted">
                        {text("presets.empty")}
                      </Label>
                      <Label variant="caption" tone="muted">
                        {text("presets.emptyHint")}
                      </Label>
                    </View>
                  )}
                </If>
              </View>
            </Scroll>
            <BaseButton
              class="w-full flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-2 hover:bg-sidebar-accent/60"
              onPress={controller.startCreate}
              testID="preset-create"
            >
              <Icon name="plus" size={16} color="muted-foreground" />
              <Label tone="muted">{text("presets.new")}</Label>
            </BaseButton>
          </View>
        }
      >
        <BaseButton
          class="w-full flex-row items-center gap-2.5 rounded-(--radius-md) px-3 py-2 hover:bg-sidebar-accent/60"
          accessibilityLabel={
            collapsed() ? text("presets.expand") : text("presets.collapse")
          }
          onPress={() => props.store.setPresetsCollapsed(!collapsed())}
          testID="presets-toggle"
        >
          <Icon
            name="layers"
            color={props.current === "presets" ? "primary" : "muted-foreground"}
          />
          <Label
            tone={props.current === "presets" ? "default" : "muted"}
            class={cx("flex-1", props.current === "presets" ? "font-medium" : null)}
          >
            {text("nav.presets")}
          </Label>
          <Icon
            name="chevronRight"
            size={14}
            color="muted-foreground"
            class={collapsed() ? "rotate-0" : "rotate-90"}
          />
        </BaseButton>
      </Collapsible>

      <Modal
        open={controller.createOpen()}
        title={text("presets.new")}
        size="sm"
        closeLabel={text("common.close")}
        onClose={controller.closeCreate}
        footer={
          <View class="flex-row items-center gap-2">
            <Button
              label={text("presets.cancel")}
              variant="ghost"
              size="sm"
              onPress={controller.closeCreate}
              testID="preset-create-cancel"
            />
            <Button
              label={text("presets.save")}
              variant="primary"
              size="sm"
              busy={controller.createBusy()}
              onPress={() => void controller.submitCreate()}
              testID="preset-create-confirm"
            />
          </View>
        }
      >
        <TextField
          value={controller.createName()}
          onChange={controller.createName.set}
          placeholder={text("presets.namePlaceholder")}
          onSubmit={() => void controller.submitCreate()}
          testID="preset-create-input"
        />
        <If when={controller.createError()}>
          {(error) => (
            <Label variant="caption" tone="danger">
              {error()}
            </Label>
          )}
        </If>
      </Modal>

      <Modal
        open={controller.renameTarget() !== null}
        title={text("presets.renameTitle")}
        size="sm"
        closeLabel={text("common.close")}
        onClose={controller.cancelRename}
        footer={
          <View class="flex-row items-center gap-2">
            <Button
              label={text("presets.cancel")}
              variant="ghost"
              size="sm"
              onPress={controller.cancelRename}
              testID="preset-rename-cancel"
            />
            <Button
              label={text("presets.save")}
              variant="primary"
              size="sm"
              busy={controller.renameBusy()}
              onPress={() => void controller.submitRename()}
              testID="preset-rename-confirm"
            />
          </View>
        }
      >
        <TextField
          value={controller.editName()}
          onChange={controller.editName.set}
          placeholder={text("presets.namePlaceholder")}
          onSubmit={() => void controller.submitRename()}
          testID="preset-rename-input"
        />
        <If when={controller.editError()}>
          {(error) => (
            <Label variant="caption" tone="danger">
              {error()}
            </Label>
          )}
        </If>
      </Modal>

      <Modal
        open={controller.deleteTarget() !== null}
        title={text("presets.deleteTitle", {
          name: controller.deleteTarget()?.name ?? "",
        })}
        size="sm"
        closeLabel={text("common.close")}
        onClose={controller.closeDelete}
        footer={
          <View class="flex-row items-center gap-2">
            <Button
              label={text("presets.cancel")}
              variant="ghost"
              size="sm"
              onPress={controller.closeDelete}
              testID="preset-delete-cancel"
            />
            <Button
              label={text("presets.deleteConfirm")}
              variant="danger"
              size="sm"
              busy={controller.deleteBusy()}
              onPress={() => void controller.confirmDelete()}
              testID="preset-delete-confirm"
            />
          </View>
        }
      >
        <Label tone="muted">{text("presets.deleteHint")}</Label>
      </Modal>
    </View>
  );
}
