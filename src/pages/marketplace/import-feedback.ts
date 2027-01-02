import type { AppStore } from "../../store";
import type { LocalImportItem, LocalImportReport } from "../../lib/types";

export function reportImport(report: LocalImportReport, store: AppStore, kind: "import_local" | "import_url"): void {
  const { items } = report;
  if (items.length === 0) return;
  const text = store.text;
  const abnormal: LocalImportItem[] = [];
  const normal: LocalImportItem[] = [];
  const counts = { added: 0, updated: 0, existing: 0, failed: 0, cancelled: 0 };
  let copyFailures = 0;
  let renamed = 0;
  for (const item of items) {
    counts[item.status] += 1;
    copyFailures += item.copy_failures?.length ?? 0;
    if (item.unmanaged_copy && item.skill) renamed += 1;
    (item.status === "failed" || item.status === "cancelled" || (item.copy_failures?.length ?? 0) > 0
      ? abnormal : normal).push(item);
  }
  if (counts.cancelled === items.length) {
    store.toast("info", text("common.cancelled"));
    return;
  }
  const first = items[0];
  if (items.length === 1 && renamed === 1 && copyFailures === 0 && first.unmanaged_copy && first.skill) {
    store.toast("info", text("install.unmanagedCopy", {
      copy: first.unmanaged_copy, installed: first.skill.rootRelpath,
    }), 4000);
    return;
  }
  const messages = (Object.keys(counts) as (keyof typeof counts)[])
    .filter((status) => counts[status] > 0)
    .map((status) => `${text(`import.local.status.${status}`)} ${counts[status]}`);
  if (copyFailures > 0) messages.push(text("notification.copyFailures", { count: copyFailures }));
  if (renamed > 0) messages.push(text("notification.renamedFolders", { count: renamed }));
  store.notify({
    tone: counts.failed === items.length ? "error" : abnormal.length > 0 ? "warning" : "info",
    title: items.length === 1 ? `${text(`operation.kind.${kind}`)} · ${first.name}` : text(`operation.kind.${kind}`),
    message: messages.join(" · "),
    importItems: [...abnormal, ...normal],
  });
}
