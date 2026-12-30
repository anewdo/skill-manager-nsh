import { Banner, Button, Label, Modal, TextField } from "../../../components/ui";
import type { AppStore } from "../../../store";
import type { LibraryController } from "../controller";

/** The dialogs that confirm or complete a library action: rename, delete, overwrite. */
export function LibraryDialogs(props: { store: AppStore; controller: LibraryController }) {
  const text = props.store.text;
  const c = props.controller;
  return (
    <>
      <Modal
        open={c.renameTarget() !== null}
        size="sm"
        title={text("common.rename")}
        closeLabel={text("common.close")}
        onClose={c.closeRename}
        footer={
          <>
            <Button label={text("common.cancel")} variant="ghost" onPress={c.closeRename} />
            <Button
              label={text("common.save")}
              variant="primary"
              disabled={c.renameBusy()}
              onPress={c.submitRename}
              testID="library-rename-confirm"
            />
          </>
        }
      >
        <TextField
          value={c.renameValue()}
          placeholder={c.renameTarget()?.displayName ?? ""}
          onChange={c.editRename}
          onSubmit={c.submitRename}
          testID="library-rename-input"
        />
        <If when={c.renameError()}>
          {(message) => (
            <Label variant="caption" tone="danger">
              {message()}
            </Label>
          )}
        </If>
      </Modal>

      <Modal
        open={c.deleteOpen()}
        title={text("common.delete")}
        closeLabel={text("common.close")}
        onClose={c.closeDelete}
        footer={
          <>
            <Button label={text("common.cancel")} variant="ghost" onPress={c.closeDelete} />
            <Button
              label={text("common.delete")}
              variant="danger"
              disabled={c.deleteBusy()}
              onPress={c.confirmDelete}
              testID="library-delete-confirm"
            />
          </>
        }
      >
        <Label>
          {c.deleteSingle() !== null && c.deleteAgentCount() > 0
            ? text("library.delete.deployed", {
                name: c.deleteSingle()?.displayName ?? "",
                count: c.deleteAgentCount(),
              })
            : c.deleteSingle() !== null
              ? text("library.delete.single", { name: c.deleteSingle()?.displayName ?? "" })
              : text("library.delete.batch", { count: c.deleteItems().length })}
        </Label>
        <If when={c.deleteDeployedCount() > 0 && c.deleteSingle() === null}>
          {() => (
            <Banner
              tone="warning"
              message={text("library.delete.deployedBatch", {
                count: c.deleteDeployedCount(),
              })}
            />
          )}
        </If>
        <If when={c.deleteItems().some((skill) => skill.localState === "modified")}>
          {() => (
            <Banner
              tone="warning"
              message={text("library.delete.modifiedWarning", {
                count: c.deleteItems().filter((skill) => skill.localState === "modified").length,
              })}
            />
          )}
        </If>
      </Modal>

      <Modal
        open={c.overwriteTarget() !== null}
        title={text("library.update.confirm.title")}
        closeLabel={text("common.close")}
        onClose={c.closeOverwrite}
        footer={
          <>
            <Button label={text("common.cancel")} variant="ghost" onPress={c.closeOverwrite} />
            <Button
              label={text("library.update.confirm.action")}
              variant="danger"
              disabled={c.overwriteBusy()}
              onPress={c.confirmOverwrite}
              testID="library-overwrite-confirm"
            />
          </>
        }
      >
        <Label>
          {text("library.update.confirm.message", {
            name: c.overwriteTarget()?.displayName ?? "",
          })}
        </Label>
      </Modal>
    </>
  );
}
