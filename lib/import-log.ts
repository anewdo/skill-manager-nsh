import * as api from "./api";
import type { AppError, LocalDiscovery, LocalImportReport } from "./types";

function errorJson(error: AppError): string {
  return JSON.stringify({
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    ...(error.details !== undefined && error.details !== null ? { details: error.details } : {}),
  });
}

async function writeLines(lines: string[]): Promise<void> {
  if (lines.length === 0) {
    return;
  }
  try {
    await api.writeLogs("local-import", lines);
  } catch {
    // Diagnostic logging never interrupts the import flow.
  }
}

export async function logDiscovery(action: string, discovery: LocalDiscovery): Promise<void> {
  const lines: string[] = [];
  for (const source of discovery.sources) {
    lines.push(
      `${action} source kind=${source.kind} status=${source.status} candidates=${source.candidate_count} path=${JSON.stringify(source.path)}`,
    );
  }
  for (const issue of discovery.issues) {
    lines.push(
      `failed subject=${JSON.stringify(`${action}-discovery`)} path=${JSON.stringify(issue.path)} error=${errorJson(issue.error)}`,
    );
  }
  await writeLines(lines);
}

export async function logImportReport(
  action: string,
  report: LocalImportReport,
): Promise<void> {
  const lines: string[] = [];
  for (const item of report.items) {
    lines.push(
      `${action} item status=${item.status} candidate=${JSON.stringify(item.candidate_id)} path=${JSON.stringify(item.path)} skill=${JSON.stringify(item.skill?.id ?? null)}`,
    );
    if (item.status === "failed" && item.error !== null) {
      lines.push(
        `failed subject=${JSON.stringify(`${action}-item`)} path=${JSON.stringify(item.path)} error=${errorJson(item.error)}`,
      );
    }
  }
  await writeLines(lines);
}
