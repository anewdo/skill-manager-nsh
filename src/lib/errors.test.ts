import { expect, test } from "nsh/test";
import { translate } from "../i18n";
import { appError, conflictSkillId, describeError, missingLibraryError } from "./errors";

test("git timeouts show the retry guidance in both languages", () => {
  const error = appError("GIT", "git total timeout after 120 seconds", {
    retryable: true,
    details: { reason: "timeout" },
  });
  for (const language of ["zh_cn", "en"] as const) {
    const text = translate(language);
    expect(describeError(error, text)).toBe(text("error.git.timeout"));
    expect(describeError(appError("GIT", "Could not resolve host"), text)).toBe(text("error.git"));
  }
});

test("missing library records tell the user to delete before installing again", () => {
  const text = translate("zh_cn");
  const missing = missingLibraryError("one");
  expect(describeError(missing, text)).toBe(text("library.detail.missingFilesHint"));
  expect(conflictSkillId(missing)).toBeNull();
  expect(describeError(appError("NOT_FOUND", "SKILL.md was not found"), text)).toBe(text("error.not_found"));
  expect(describeError(appError("IO", "Permission denied"), text)).toBe(text("error.io"));
  expect(conflictSkillId(appError("CONFLICT", "already installed", { details: { skillId: "one" } }))).toBe("one");
});

test("source scan errors show the entry limit for the selected folder", () => {
  const error = appError("INVALID_INPUT", "too many entries", {
    details: { reason: "too_many_source_entries", limit: 262144 },
  });
  expect(describeError(error, translate("zh_cn")).includes("262,144")).toBe(true);
});

test("failed library rollback shows the original backup path", () => {
  const path = "C:/应用数据/recovery/replace-one";
  const error = appError("INTERNAL", "rollback failed", {
    details: { reason: "library_rollback_failed", backupPath: path },
  });
  for (const language of ["zh_cn", "en"] as const) {
    const text = translate(language);
    expect(describeError(error, text)).toBe(text("error.library_rollback_failed", { path }));
    expect(describeError(error, text).includes(path)).toBe(true);
  }
});
