import { List, Scroll, View } from "nsh";
import { AgentBrand } from "../../../components/agent-brand";
import { ChevronDown, ChevronRight, Download, Folder, Package, RefreshCw } from "nsh-icon-lucide";
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  EmptyState,
  Icon,
  Label,
  ListGroup,
  ListRow,
  Modal,
  Notices,
  Spinner,
  Toolbar,
} from "../../../components/ui";
import type { AppStore } from "../../../store";
import type { ImportController } from "../import-controller";
import type { ImportGroup, LocalImportRow } from "../import-model";
import { ImportCandidateRow } from "./ImportCandidateRow";

export function LocalImportPanel(props: { store: AppStore; controller: ImportController }) {
  const text = props.store.text;
  const c = props.controller;
  const groupAgentKey = (group: ImportGroup): string | null => {
    if (group.candidates[0]?.origin.kind !== "agent") return null;
    return props.store.agents().find((agent) => agent.display_name === group.label)?.key ?? null;
  };

  return (
    <View
      class="flex-1 pt-3"
      onFileDrop={c.localBusy() ? undefined : (event) => c.dropLocal(event.uris)}
      testID="import-local-drop"
    >
      <Toolbar>
        <Checkbox
          checked={c.localAllSelected()}
          indeterminate={c.localSomeSelected()}
          disabled={c.localBusy() || c.localCandidates().length === 0}
          label={text("common.selectAll")}
          onChange={c.toggleAllLocal}
          testID="import-local-select-all"
        />
        <Label tone="muted">{text("import.local.found", { count: c.localCandidates().length })}</Label>
        <View class="flex-1" />
        <Button
          label={text("import.local.scan")}
          icon={RefreshCw}
          variant="ghost"
          busy={c.localLoading()}
          disabled={c.localBusy()}
          onPress={c.rescanLocal}
          testID="import-local-scan"
        />
        <Button
          label={text("import.local.chooseFolder")}
          icon={Folder}
          disabled={c.localBusy()}
          onPress={c.chooseFolder}
          testID="import-local-folder"
        />
        <Button
          label={text("import.local.chooseZip")}
          icon={Package}
          disabled={c.localBusy()}
          onPress={c.chooseZip}
          testID="import-local-zip"
        />
        <Button
          label={text("import.action", { count: c.localSelected() })}
          icon={Download}
          variant="primary"
          busy={c.localChecking()}
          disabled={c.localBusy() || c.localSelected() === 0}
          onPress={c.importLocalSelected}
          testID="import-local-submit"
        />
      </Toolbar>

      <View class="gap-2 pb-3">
        <Notices>
          <If when={c.localHasZip()}>
            {() => (
              <Label variant="caption" tone="muted" testID="import-local-zip-session">
                {text("import.local.zipSession")}
              </Label>
            )}
          </If>
          <If when={c.localLoading()}>
            {() => (
              <View class="flex-row items-center gap-2">
                <Spinner />
                <Label tone="muted">{text("import.local.discovering")}</Label>
              </View>
            )}
          </If>
          <If when={c.localDiscovery().sources.length > 0 || c.localDiscovery().issues.length > 0}>
            {() => (
              <View class="flex-row justify-end">
                <Button
                  label={text("common.clear")}
                  size="sm"
                  variant="ghost"
                  disabled={c.localBusy()}
                  onPress={c.discardLocal}
                  testID="import-local-discard"
                />
              </View>
            )}
          </If>
        </Notices>
      </View>

      <If when={c.localRows().length === 0 && !c.localLoading()}>
        {() => (
          <EmptyState
            icon={Folder}
            title={text("common.noSkills")}
            hint={text("import.local.emptyHint")}
          />
        )}
      </If>

      <If when={c.localRows().length > 0}>
        {() => (
          <List<LocalImportRow>
            each={c.localRows()}
            keyExtractor={(row) => row.id}
            estimatedItemSize={88}
            class="flex-1"
            contentClass="gap-1 px-6 pt-2 pb-6"
            testID="import-local-list"
          >
            {(row) => (
              <View class="gap-1">
                <If when={row().group}>
                  {(group) => (
                    <>
                      <ListRow
                        flat
                        onPress={() => c.toggleGroup(group().key)}
                        testID={`import-local-group-${group().key}`}
                      >
                        <If
                          when={groupAgentKey(group())}
                          else={<Icon icon={Folder} size={18} />}
                        >
                          {(key) => <AgentBrand agentKey={key()} size={20} />}
                        </If>
                        <View class="flex-1 flex-row items-center gap-2">
                          <Label variant="strong">{group().label}</Label>
                          <Badge label={String(group().candidates.length)} />
                        </View>
                        <Label variant="caption" tone="muted" lines={1} class="max-w-[50%]">
                          {group().roots.length === 1
                            ? (group().roots[0] ?? "")
                            : text("import.local.groupRoots", { count: group().roots.length })}
                        </Label>
                        <Icon
                          icon={c.collapsedGroups().has(group().key) ? ChevronRight : ChevronDown}
                        />
                      </ListRow>
                      <If when={!c.collapsedGroups().has(group().key)}>
                        {() => (
                          <ListGroup testID={`import-local-group-items-${group().key}`}>
                            <Each of={group().candidates} key={(candidate) => candidate.id}>
                              {(candidate) => (
                                <ImportCandidateRow
                                  candidate={candidate()}
                                  selected={c.localSelectedIds().has(candidate().id)}
                                  disabled={c.localBusy()}
                                  text={text}
                                  plain
                                  onToggle={(checked) => c.toggleLocal(candidate().id, checked)}
                                />
                              )}
                            </Each>
                          </ListGroup>
                        )}
                      </If>
                    </>
                  )}
                </If>
                <If when={row().source}>
                  {(source) => (
                    <Label variant="caption" tone="muted" selectable>
                      {`${source().path}: ${text(
                        source().status === "invalid"
                          ? "import.local.allInvalid"
                          : "import.local.sourceEmpty",
                      )}`}
                    </Label>
                  )}
                </If>
                <If when={row().issue}>
                  {(issue) => (
                    <Banner
                      tone="warning"
                      message={`${issue().path}: ${props.store.errorText(issue().error)}`}
                    />
                  )}
                </If>
              </View>
            )}
          </List>
        )}
      </If>

      <Modal
        open={c.localReimport() !== null}
        title={text("import.local.overwrite.title")}
        closeLabel={text("common.close")}
        onClose={c.closeLocalReimport}
        footer={
          <>
            <Button
              label={text("common.cancel")}
              variant="ghost"
              onPress={c.closeLocalReimport}
              testID="import-local-overwrite-cancel"
            />
            <Button
              label={text("import.local.overwrite.action")}
              variant="danger"
              onPress={c.confirmLocalReimport}
              testID="import-local-overwrite-confirm"
            />
          </>
        }
      >
        <Banner tone="warning" message={text("import.local.overwrite.message")} />
        <Scroll class="max-h-[240px]" contentClass="gap-2" testID="import-local-overwrite-list">
          <Each of={c.localReimport()?.changes ?? []} key={(change) => change.candidate_id}>
            {(change) => <Label>{change().display_name}</Label>}
          </Each>
        </Scroll>
      </Modal>

    </View>
  );
}
