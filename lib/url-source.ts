import { appError } from "./errors";
import { marketplaceSource } from "./source";
import type { SkillSource } from "./types";

const MAX_PATH_BYTES = 512;
const MAX_PATH_DEPTH = 16;

/** Builds the canonical source of one GitHub URL import candidate. */
export function urlSource(repository: string, gitRef: string, root: string): SkillSource {
  const base = marketplaceSource(repository, "skill");
  if (base.source_type !== "github" || base.repository === undefined) {
    throw appError("INVALID_INPUT", "URL import requires a GitHub repository");
  }
  if (root !== "") {
    safeRelativePath(root);
  }
  validateGitReference(gitRef);
  return {
    source_type: "github",
    source_key: `github:${JSON.stringify([base.repository, gitRef, root])}`,
    repository: base.repository,
    git_ref: gitRef,
    subpath: root,
    url: base.url,
  };
}

/** Mirrors the native path validator used for snapshot roots and candidates. */
export function safeRelativePath(path: string): void {
  if (
    path.length === 0 ||
    utf8Length(path) > MAX_PATH_BYTES ||
    path.includes("\\") ||
    path.includes(":") ||
    /[\u0000-\u001f\u007f-\u009f]/.test(path) ||
    path.split("/").length > MAX_PATH_DEPTH ||
    path.split("/").some((part) =>
      part.length === 0 ||
      part === "." ||
      part === ".." ||
      part.endsWith(".") ||
      part.endsWith(" ") ||
      isWindowsDevice(part)
    )
  ) {
    throw appError("UNSAFE_PATH", "invalid skill file path");
  }
}

function validateGitReference(reference: string): void {
  const name = reference.startsWith("refs/heads/")
    ? reference.slice("refs/heads/".length)
    : reference.startsWith("refs/tags/")
      ? reference.slice("refs/tags/".length)
      : null;
  if (
    name === null ||
    name.length === 0 ||
    /[ \\:?*\[~^]/.test(reference) ||
    reference.includes("..") ||
    reference.includes("@{") ||
    /[\u0000-\u001f\u007f-\u009f]/.test(reference) ||
    name.split("/").some((part) =>
      part.length === 0 ||
      part.startsWith(".") ||
      part.endsWith(".") ||
      part.endsWith(".lock")
    )
  ) {
    throw appError("INVALID_INPUT", "invalid Git reference");
  }
}

function isWindowsDevice(component: string): boolean {
  const stem = component.split(".")[0] ?? component;
  const upper = stem.toUpperCase();
  if (["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].includes(upper)) {
    return true;
  }
  const prefix = upper.slice(0, 3);
  return (
    (prefix === "COM" || prefix === "LPT") &&
    ["1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³"].includes(upper.slice(3))
  );
}

function utf8Length(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
