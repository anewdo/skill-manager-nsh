import type { AppError, LocalDiscovery, LocalImportReport } from "./types";

function errorJson(error: AppError): string {
  return JSON.stringify({
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    ...(error.details !== undefined && error.details !== null ? { details: error.details } : {}),
  });
}

export function logDiscovery(action: string, discovery: LocalDiscovery): void {
  for (const source of discovery.sources) {
    console.info(
      `[local-import] ${action} source kind=${source.kind} status=${source.status} candidates=${source.candidate_count} path=${JSON.stringify(source.path)}`,
    );
  }
  for (const issue of discovery.issues) {
    console.warn(
      `[local-import] failed subject=${JSON.stringify(`${action}-discovery`)} path=${JSON.stringify(issue.path)} error=${errorJson(issue.error)}`,
    );
  }
}

export function logImportReport(action: string, report: LocalImportReport): void {
  for (const item of report.items) {
    console.info(
      `[local-import] ${action} item status=${item.status} candidate=${JSON.stringify(item.candidate_id)} path=${JSON.stringify(item.path)} skill=${JSON.stringify(item.skill?.id ?? null)}`,
    );
    if (item.status === "failed" && item.error !== null) {
      console.warn(
        `[local-import] failed subject=${JSON.stringify(`${action}-item`)} path=${JSON.stringify(item.path)} error=${errorJson(item.error)}`,
      );
    }
  }
}
