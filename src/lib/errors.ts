import type { MessageKey, Translate } from "../i18n";
import { formatCount } from "./format";
import type { AppError, ErrorCode } from "./types";

const errorCodes: ErrorCode[] = [
  "INVALID_INPUT",
  "UNSAFE_PATH",
  "DATABASE",
  "IO",
  "NOT_FOUND",
  "CONFLICT",
  "NETWORK",
  "GIT",
  "INVALID_SKILL",
  "AMBIGUOUS_SKILL",
  "LOCAL_MODIFIED",
  "INVALID_PATH",
  "PATH_CONFLICT",
  "CANCELLED",
  "UNSUPPORTED",
  "INTERNAL",
];

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && (errorCodes as string[]).includes(value);
}

/** Builds a structured error that crosses the native boundary unchanged. */
export function appError(
  code: ErrorCode,
  message: string,
  options: { retryable?: boolean; details?: object } = {},
): AppError {
  return {
    code,
    message,
    retryable: options.retryable === true,
    details: options.details,
  };
}

export function missingLibraryError(skillId: string): AppError {
  return appError("NOT_FOUND", "library directory is missing; delete the record before reinstalling", {
    details: { reason: "library_missing", skillId },
  });
}

/** The structured error the native module rejected with, kept as it is. */
export function toAppError(error: unknown): AppError {
  if (typeof error === "object" && error !== null) {
    const fields = error as Record<string, unknown>;
    if (
      isErrorCode(fields.code) &&
      typeof fields.message === "string" &&
      typeof fields.retryable === "boolean"
    ) {
      return error as AppError;
    }
    const message = typeof fields.message === "string" ? fields.message : String(error);
    return {
      code: isErrorCode(fields.code) ? fields.code : "INTERNAL",
      message,
      retryable: fields.retryable === true,
      details:
        typeof fields.details === "object" && fields.details !== null
          ? fields.details
          : undefined,
    };
  }
  return {
    code: "INTERNAL",
    message: typeof error === "string" ? error : String(error),
    retryable: false,
  };
}

const loggedErrors = new WeakSet<object>();

/** Writes the raw error detail to the app log; the UI only shows translated text. */
export function logError(error: AppError, context?: string): void {
  if (error.code === "CANCELLED" || loggedErrors.has(error)) {
    return;
  }
  loggedErrors.add(error);
  const detail = JSON.stringify({
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    ...(error.details !== undefined && error.details !== null ? { details: error.details } : {}),
  });
  console.warn(`[error]${context === undefined ? "" : ` ${context}`} ${detail}`);
}

const invalidSkillReasonKeys: Record<string, MessageKey> = {
  path_budget: "error.invalid_skill.path_budget",
  too_many_files: "error.invalid_skill.too_many_files",
  skill_md_too_large: "error.invalid_skill.skill_md_too_large",
  skill_too_large: "error.invalid_skill.skill_too_large",
  file_too_large: "error.invalid_skill.file_too_large",
  not_utf8: "error.invalid_skill.not_utf8",
};

export function describeError(error: AppError, t: Translate, context?: string): string {
  logError(error, context);
  const recoveryPath = libraryRecoveryPath(error);
  if (recoveryPath !== null) {
    return t("error.library_rollback_failed", { path: recoveryPath });
  }
  if (error.code === "INVALID_INPUT") {
    const details = error.details as { reason?: string; limit?: number } | undefined;
    if (details?.reason === "too_many_source_entries" && typeof details.limit === "number") {
      return t("error.too_many_source_entries", { limit: formatCount(details.limit) });
    }
  }
  if (
    error.code === "GIT" &&
    (error.details as { reason?: string } | undefined)?.reason === "timeout"
  ) {
    return t("error.git.timeout");
  }
  if (
    error.code === "NOT_FOUND" &&
    (error.details as { reason?: string } | undefined)?.reason === "library_missing"
  ) {
    return t("library.detail.missingFilesHint");
  }
  if (
    error.code === "CONFLICT" &&
    typeof error.details === "object" &&
    error.details !== null &&
    (error.details as Record<string, unknown>).reason === "deployment_pending"
  ) {
    return t("agents.deploymentPending");
  }
  if (
    error.code === "INVALID_SKILL" &&
    typeof error.details === "object" &&
    error.details !== null
  ) {
    const reason = (error.details as Record<string, unknown>).reason;
    if (typeof reason === "string" && reason in invalidSkillReasonKeys) {
      return t(invalidSkillReasonKeys[reason]);
    }
  }
  const key = `error.${error.code.toLowerCase()}` as MessageKey;
  return t(key);
}

export function libraryRecoveryPath(error: AppError): string | null {
  const details = error.details as { reason?: string; backupPath?: string } | undefined;
  return details?.reason === "library_rollback_failed" && typeof details.backupPath === "string"
    ? details.backupPath
    : null;
}

/** The Installed Skill a lineage conflict points at, when the backend named one. */
export function conflictSkillId(error: AppError): string | null {
  if (error.code !== "CONFLICT" || typeof error.details !== "object" || error.details === null) {
    return null;
  }
  const id = (error.details as Record<string, unknown>).skillId;
  return typeof id === "string" ? id : null;
}
