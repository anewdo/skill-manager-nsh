import { FsNative } from "skills-manager-nsh-native";
import { lstat, readFile, stat } from "fs/promises";
import { join } from "path";
import { appError, missingLibraryError, toAppError } from "./errors";
import { appDataDirectory, pathKey } from "./paths";

export const MAX_SKILL_MD_BYTES = 1024 * 1024;
const MANIFEST_NAME = "SKILL.md";
const UTF8_FAILURE_MESSAGE = "SKILL.md is not UTF-8";

export function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** 检查库目录，保留缺失记录并区分文件系统错误。 */
export async function requireLibraryDirectory(root: string, skillId: string): Promise<void> {
  try {
    const metadata = await lstat(root);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw appError("UNSAFE_PATH", "library skill root must be a real directory");
    }
  } catch (error) {
    if (isEnoent(error)) {
      throw missingLibraryError(skillId);
    }
    const failure = toAppError(error);
    throw failure.code === "INTERNAL" ? appError("IO", failure.message) : failure;
  }
}

/** Whether a path sits inside the application data directory's fs read grant. */
export function isInsideDataDir(target: string): boolean {
  const root = pathKey(appDataDirectory()).replace(/\/+$/, "");
  const key = pathKey(target);
  return key === root || key.startsWith(`${root}/`);
}

/**
 * Reads a SKILL.md under dataDir with fs/promises using the shared 1 MiB byte
 * limit and strict UTF-8 check; errors are already structured AppErrors.
 */
export async function readDataDirSkillMd(
  path: string,
  tooLargeMessage: string,
): Promise<string> {
  try {
    const stats = await stat(path);
    if (!stats.isFile()) {
      throw appError("NOT_FOUND", "SKILL.md is not a regular file");
    }
  } catch (error) {
    if (isEnoent(error)) {
      throw appError("NOT_FOUND", "SKILL.md was not found");
    }
    const failure = toAppError(error);
    throw failure.code === "INTERNAL" ? appError("IO", failure.message) : failure;
  }
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (isEnoent(error)) {
      throw appError("NOT_FOUND", "SKILL.md was not found");
    }
    throw appError("IO", toAppError(error).message);
  }
  if (bytes.byteLength > MAX_SKILL_MD_BYTES) {
    throw appError("INVALID_SKILL", tooLargeMessage);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw appError("INVALID_SKILL", UTF8_FAILURE_MESSAGE);
  }
}

/** Reads a Skill root's SKILL.md with the preview size limit. */
export async function readSkillDocument(skillRoot: string): Promise<string> {
  const path = join(skillRoot, MANIFEST_NAME);
  if (isInsideDataDir(path)) {
    return readDataDirSkillMd(path, "SKILL.md exceeds the 1 MiB preview limit");
  }
  const content = await FsNative.readLimitedTextFile(path, MAX_SKILL_MD_BYTES);
  if (content === null) {
    throw appError("NOT_FOUND", "SKILL.md was not found");
  }
  return content;
}

/** Reads the manifest of one directory entry for an explicit preview. */
export async function readManifestPreview(
  directory: string,
): Promise<{ path: string; content: string }> {
  const manifest = join(directory, MANIFEST_NAME);
  if (isInsideDataDir(manifest)) {
    try {
      const content = await readDataDirSkillMd(
        manifest,
        "SKILL.md exceeds the 1 MiB preview limit",
      );
      return { path: manifest, content };
    } catch (error) {
      const failure = toAppError(error);
      if (failure.code === "NOT_FOUND") {
        throw appError("NOT_FOUND", "SKILL.md was not found in this directory entry");
      }
      throw failure;
    }
  }
  const content = await FsNative.readLimitedTextFile(manifest, MAX_SKILL_MD_BYTES);
  if (content === null) {
    throw appError("NOT_FOUND", "SKILL.md was not found in this directory entry");
  }
  return { path: manifest, content };
}
