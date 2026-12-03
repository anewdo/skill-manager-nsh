import type { MessageKey, Translate } from "../../i18n";
import type { AppError } from "../../lib/types";

/** Windows compares paths case-insensitively; the Unix ones do not. */
function isWindowsPath(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/**
 * A path under the home directory, with `~` standing in for it.
 *
 * `home` is the platform's home directory, the same one a shell expands `~`
 * to, so the abbreviation keeps that meaning on every platform.
 */
export function abbreviateHome(path: string, home: string | null): string {
  if (home === null) {
    return path;
  }
  const prefix = home.replace(/[\\/]+$/, "");
  if (prefix === "") {
    return path;
  }
  const windows = isWindowsPath(prefix);
  const normalize = (value: string) => value.replace(/\\/g, "/");
  const head = windows ? normalize(path).toLowerCase() : normalize(path);
  const target = windows ? normalize(prefix).toLowerCase() : normalize(prefix);
  if (!head.startsWith(target)) {
    return path;
  }
  const rest = path.slice(prefix.length);
  if (rest !== "" && !rest.startsWith("/") && !rest.startsWith("\\")) {
    return path;
  }
  return `~${rest}`;
}

/** The field an Agent write error belongs to. */
export type AgentErrorField = "name" | "global" | "project" | "form";

export interface AgentFieldError {
  field: AgentErrorField;
  message: string;
}

const conflictKeys: Record<string, MessageKey> = {
  builtin: "agents.error.builtin",
  builtin_nested: "agents.error.builtinNested",
  custom: "agents.error.custom",
  custom_nested: "agents.error.customNested",
  central_repo: "agents.error.centralRepo",
  central_repo_nested: "agents.error.centralRepoNested",
};

/**
 * The sentence for a refused Agent write: a path problem names the field it
 * belongs to, everything else is a form-level failure.
 */
export function agentFieldError(error: AppError, t: Translate): AgentFieldError {
  const details =
    typeof error.details === "object" && error.details !== null
      ? (error.details as Record<string, unknown>)
      : {};
  const reason = typeof details.reason === "string" ? details.reason : null;
  const project = details.field === "project";

  if (error.code === "INVALID_PATH") {
    const field: AgentErrorField = project ? "project" : "global";
    if (reason === "not_directory") {
      return { field, message: t("agents.error.notDirectory") };
    }
    if (reason === "unverifiable") {
      return { field, message: t("agents.error.unverifiable") };
    }
    return {
      field,
      message: project ? t("agents.error.projectFormat") : t("agents.error.globalFormat"),
    };
  }

  if (error.code === "INVALID_INPUT" && details.field === "name") {
    return { field: "name", message: t("agents.nameRequired") };
  }

  if (error.code === "PATH_CONFLICT" && reason !== null) {
    const key = conflictKeys[reason];
    if (key !== undefined) {
      const name = typeof details.agent === "string" ? details.agent : "";
      return { field: "global", message: t(key, { name }) };
    }
  }

  return { field: "form", message: error.message };
}

/**
 * The sentence for a refused Agent deletion: an Agent that still has recorded
 * deployments cannot be removed until they are retracted.
 */
export function agentDeleteError(error: AppError, t: Translate): string | null {
  const details =
    typeof error.details === "object" && error.details !== null
      ? (error.details as Record<string, unknown>)
      : {};
  if (error.code === "CONFLICT" && details.reason === "deployments_exist") {
    return t("agents.deleteBlocked");
  }
  return null;
}
