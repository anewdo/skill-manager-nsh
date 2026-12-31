import type {
  AppError,
  ImportCandidate,
  LocalDiscovery,
  LocalImportReport,
  LocalImportSource,
  OperationTerminal,
} from "../../lib/types";
import type { TextFn } from "../../store";

/** The directory a candidate sits in, on either separator. */
function pathRoot(path: string): string {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index > 0 ? path.slice(0, index) : path;
}

export interface ImportGroup {
  key: string;
  label: string;
  /** The distinct directories the group's candidates sit in. */
  roots: string[];
  candidates: ImportCandidate[];
}

export interface LocalImportRow {
  id: string;
  group?: ImportGroup;
  issue?: { path: string; error: AppError };
  source?: LocalImportSource;
}

export function localImportRows(
  groups: ImportGroup[],
  discovery: LocalDiscovery,
): LocalImportRow[] {
  const rows: LocalImportRow[] = [];
  for (const group of groups) {
    rows.push({ id: group.key, group });
  }
  for (const source of discovery.sources) {
    if (source.status === "empty" || source.status === "invalid") {
      rows.push({ id: `source-${source.id}`, source });
    }
  }
  discovery.issues.forEach((issue, index) => rows.push({ id: `issue-${index}`, issue }));
  return rows;
}

export function summarizeImport(report: LocalImportReport, text: TextFn): string {
  const counts = { added: 0, updated: 0, existing: 0, failed: 0, cancelled: 0 };
  for (const item of report.items) counts[item.status] += 1;
  const parts = (Object.keys(counts) as (keyof typeof counts)[])
    .filter((status) => counts[status] > 0)
    .map((status) => `${text(`import.local.status.${status}`)} ${counts[status]}`);
  return parts.length > 0 ? parts.join(" · ") : "0";
}

/** 保留已返回的逐项结果，排队取消或任务失败时补齐本次提交项。 */
export function settledImport(
  snapshot: OperationTerminal<LocalImportReport>,
  submitted: readonly Pick<ImportCandidate, "id" | "name" | "path">[],
): { report: LocalImportReport; tone: "success" | "warning" | "info" } {
  const report: LocalImportReport = snapshot.state === "succeeded" ? snapshot.result : {
    items: submitted.map((candidate) => ({
      candidate_id: candidate.id, name: candidate.name, path: candidate.path,
      status: snapshot.state === "cancelled" ? "cancelled" : "failed",
      skill: null, error: snapshot.error,
    })),
  };
  return {
    report,
    tone: report.items.some((item) => item.status === "failed") ? "warning"
      : report.items.some((item) => item.status === "cancelled") ? "info" : "success",
  };
}

/** 按本地来源分组，保留发现顺序。 */
export function groupCandidates(
  candidates: readonly ImportCandidate[],
  text: TextFn,
): ImportGroup[] {
  const groups = new Map<string, ImportGroup>();
  for (const candidate of candidates) {
    const key = `${candidate.origin.kind}-${candidate.origin.source_id}`;
    const root = pathRoot(candidate.path);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        key,
        label:
          candidate.origin.kind === "agent"
            ? candidate.origin.label
            : text("agents.custom"),
        roots: [root],
        candidates: [candidate],
      });
    } else {
      group.candidates.push(candidate);
      if (!group.roots.includes(root)) {
        group.roots.push(root);
      }
    }
  }
  return [...groups.values()];
}
