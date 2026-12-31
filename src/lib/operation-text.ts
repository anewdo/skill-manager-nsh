import type { MessageKey, Translate } from "../i18n";
import { describeError } from "./errors";
import { formatBytes, formatCount, progressPercent } from "./format";
import { parseGitProgress } from "./git-progress";
import type { OperationKind, OperationSnapshot } from "./types";

const kindKeys: Record<Exclude<OperationKind, "install">, MessageKey> = {
  import_local: "operation.kind.import_local",
  import_url: "operation.kind.import_url",
  check_updates: "operation.kind.check_updates",
  apply_update: "operation.kind.apply_update",
  delete: "operation.kind.delete",
  rename: "operation.kind.rename",
  deploy: "operation.kind.deploy",
  undeploy: "operation.kind.undeploy",
  clear_dangling_link: "operation.kind.clear_dangling_link",
  preset_sync: "operation.kind.preset_sync",
};

const phaseKeys: Record<string, MessageKey> = {
  copying: "operation.phase.copying",
  downloading: "operation.phase.downloading",
  validating: "operation.phase.validating",
  installing: "operation.phase.installing",
  renaming: "operation.phase.renaming",
  deleting: "operation.phase.deleting",
  checking: "operation.phase.checking",
  deploying: "operation.phase.deploying",
};

const gitStepKeys: Record<string, MessageKey> = {
  "starting git": "operation.git.starting",
  "fetching repository": "operation.git.fetching",
  "downloading skill files": "operation.git.downloading_files",
  "staging files": "operation.git.staging",
  "cleaning up": "operation.git.cleaning",
  "repository metadata": "operation.git.metadata",
  "selecting skill": "operation.git.selecting",
  "preparing files": "operation.git.preparing",
  "reading skill metadata": "operation.git.reading",
  "validating skill files": "operation.git.validating",
  "comparing skill trees": "operation.git.comparing",
  "verifying file contents": "operation.git.verifying",
};

/** What an operation is, in a few words: the Skill an install fetches, else what it does. */
export function operationTitle(t: Translate, snapshot: OperationSnapshot): string {
  if (snapshot.kind === "install") {
    return snapshot.label?.name ?? t("operation.unnamed");
  }
  if (
    (snapshot.kind === "preset_sync" ||
      snapshot.kind === "deploy" ||
      snapshot.kind === "undeploy" ||
      snapshot.kind === "clear_dangling_link") &&
    snapshot.label?.name
  ) {
    return `${t(kindKeys[snapshot.kind])} · ${snapshot.label.name}`;
  }
  return t(kindKeys[snapshot.kind]);
}

function phaseLabel(t: Translate, phase: string): string {
  const key = phaseKeys[phase];
  return key === undefined ? t("operation.working") : t(key);
}

function gitStepText(t: Translate, detail: string): string | null {
  const key = gitStepKeys[detail];
  if (key !== undefined) {
    return t(key);
  }
  const transfer = parseGitProgress(detail);
  if (transfer === null) {
    return null;
  }
  const transferKey: MessageKey =
    transfer.step === "Receiving objects"
      ? "operation.git.receiving"
      : transfer.step === "Writing files"
        ? "operation.git.writing"
        : "operation.git.resolving";
  const label = transfer.total === "1"
    ? t(transfer.step === "Receiving objects" ? "operation.git.receiving_objects"
      : transfer.step === "Writing files" ? "operation.git.writing_files" : "operation.git.resolving_deltas")
    : t(transferKey, { current: transfer.current, total: transfer.total });
  return transfer.prefix === undefined ? label : `${transfer.prefix} · ${label}`;
}

/** The step the backend reported in English, in the user's language when it is a known one. */
function stepLabel(t: Translate, detail: string): string {
  const translated = gitStepText(t, detail);
  if (translated !== null) {
    return translated;
  }
  const separator = detail.lastIndexOf(" · ");
  if (separator < 0) {
    return detail;
  }
  const prefix = detail.slice(0, separator);
  const step = gitStepText(t, detail.slice(separator + 3));
  return step === null ? prefix : `${prefix} · ${step}`;
}

/**
 * Where an operation is, as one line: its state while it waits, is being
 * cancelled or failed; else its phase with the numbers that phase has.
 * `speed` is its transfer rate in bytes per second, when known.
 */
export function operationDetail(
  t: Translate,
  snapshot: OperationSnapshot,
  speed?: number,
): string {
  if (snapshot.state === "queued") {
    return t("operation.waiting");
  }
  if (snapshot.cancel_requested) {
    return t("operation.cancelling");
  }
  if (snapshot.state === "failed") {
    return snapshot.error === null ? t("operation.failed") : describeError(snapshot.error, t);
  }
  const progress = snapshot.progress;
  if (progress === null) {
    return t("operation.working");
  }
  if (snapshot.kind === "import_local" && progress.phase === "downloading" &&
    progress.detail === "staging files" && progress.current != null) {
    return [t("operation.phase.copying"), t("operation.copy.processed", {
      count: formatCount(progress.current),
    })].join(" · ");
  }
  const parts = [phaseLabel(t, progress.phase)];
  if (progress.phase === "downloading") {
    if (progress.detail != null && !(progress.bytes != null && progress.bytes > 0 &&
      parseGitProgress(progress.detail) !== null)) {
      parts.push(stepLabel(t, progress.detail));
    } else if (progress.detail == null) {
      const percent = progressPercent(progress);
      if (percent !== undefined) {
        parts.push(`${Math.round(percent)}%`);
      }
    }
    if (progress.bytes != null && progress.bytesTotal != null) {
      parts.push(`${formatBytes(progress.bytes)} / ${formatBytes(progress.bytesTotal)}`);
    } else if (progress.bytes != null && progress.bytes > 0) {
      parts.push(t("operation.download.received", { bytes: formatBytes(progress.bytes) }));
    }
    if (speed !== undefined && speed > 0) {
      parts.push(`${formatBytes(speed)}/s`);
    }
    return parts.join(" · ");
  }
  if (progress.current != null && progress.total != null) {
    parts.push(`${progress.current}/${progress.total}`);
  }
  if (progress.detail != null) {
    parts.push(stepLabel(t, progress.detail));
  }
  return parts.join(" · ");
}

/** Whether the user may still ask an operation to stop. */
export function isCancellable(snapshot: OperationSnapshot): boolean {
  if (snapshot.cancel_requested) {
    return false;
  }
  return (
    snapshot.state === "queued" ||
    (snapshot.state === "running" && snapshot.progress?.cancellable === true)
  );
}
