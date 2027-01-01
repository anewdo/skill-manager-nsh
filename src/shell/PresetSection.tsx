import { Scroll, View } from "nsh";
import { ChevronRight, Layers, Pencil, Plus, Trash } from "nsh-icon-lucide";
import { Button, Collapsible, cx, Icon, IconButton, Label, Modal, NavList, NavRow, Pressable, TextField } from "../components/ui";
import type { AppStore } from "../store";
import { createPresetSidebarController } from "./preset-sidebar";
import type { PageId } from "./Sidebar";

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
    <View class="min-h-0" testID="presets-section">
      <Collapsible
        open={!collapsed()}
        class="min-h-0"
        content={
          <View class="min-h-0 gap-1">
            <Scroll class="min-h-0 max-h-[180px]">
              <View class="gap-1">
                <If when={presets().length > 0}>
                  {() => (
                    <NavList>
                      <Each of={presets()} key={(preset) => preset.id}>
                        {(preset) => {
                          const selected = () =>
                            props.current === "presets" &&
                            props.store.selectedPresetId() === preset().id;
                          return (
                            <NavRow
                              selected={selected()}
                              onPress={() => {
                                props.store.selectPreset(preset().id);
                                props.onNavigate("presets");
                              }}
                              label={preset().name}
                              variant="sidebar"
                              class="px-3 py-1.5"
                              testID={`nav-preset-${preset().id}`}
                              actions={
                                <>
                                  <IconButton
                                    icon={Pencil}
                                    label={text("common.rename")}
                                    size="sm"
                                    onPress={() => controller.startRename(preset())}
                                    testID={`preset-rename-${preset().id}`}
                                  />
                                  <IconButton
                                    icon={Trash}
                                    label={text("common.delete")}
                                    tone="danger"
                                    size="sm"
                                    onPress={() => controller.requestDelete(preset())}
                                    testID={`preset-delete-${preset().id}`}
                                  />
                                </>
                              }
                            />
                          );
                        }}
                      </Each>
                    </NavList>
                  )}
                </If>

                <If when={presets().length === 0}>
                  {() => (
                    <View class="px-3 py-2">
                      <Label variant="caption" tone="muted">
                        {text("presets.empty")}
                      </Label>
                    </View>
                  )}
                </If>
              </View>
            </Scroll>
            <Pressable
              variant="sidebar"
              onPress={controller.startCreate}
              testID="preset-create"
            >
              <Icon icon={Plus} size={16} color="muted-foreground" />
              <Label tone="muted">{text("presets.new")}</Label>
            </Pressable>
          </View>
        }
      >
        <Pressable
          variant="sidebar"
          accessibilityLabel={
            collapsed() ? text("presets.expand") : text("presets.collapse")
          }
          onPress={() => props.store.setPresetsCollapsed(!collapsed())}
          testID="presets-toggle"
        >
          <Icon
            icon={Layers}
            color={props.current === "presets" ? "primary" : "muted-foreground"}
          />
          <Label
            tone={props.current === "presets" ? "default" : "muted"}
            class={cx("flex-1", props.current === "presets" ? "font-medium" : null)}
          >
            {text("nav.presets")}
          </Label>
          <Icon
            icon={ChevronRight}
            size={14}
            color="muted-foreground"
            class={collapsed() ? "rotate-0" : "rotate-90"}
          />
        </Pressable>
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
              label={text("common.cancel")}
              variant="ghost"
              size="sm"
              onPress={controller.closeCreate}
              testID="preset-create-cancel"
            />
            <Button
              label={text("common.save")}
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
              label={text("common.cancel")}
              variant="ghost"
              size="sm"
              onPress={controller.cancelRename}
              testID="preset-rename-cancel"
            />
            <Button
              label={text("common.save")}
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
              label={text("common.cancel")}
              variant="ghost"
              size="sm"
              onPress={controller.closeDelete}
              testID="preset-delete-cancel"
            />
            <Button
              label={text("common.delete")}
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
