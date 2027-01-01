import { FsNative } from "skills-manager-nsh-native";
import { join } from "path";
import { appError, missingLibraryError } from "./errors";

const MAX_SKILL_MD_BYTES = 1024 * 1024;

export async function libraryDirectoryExists(root: string): Promise<boolean> {
  const [info] = await FsNative.inspectPaths([root]);
  if (info.error !== null) throw appError("IO", info.error);
  if (!info.exists) return false;
  if (info.isLink || !info.isDir) {
    throw appError("UNSAFE_PATH", "library skill root must be a real directory");
  }
  return true;
}

export async function requireLibraryDirectory(root: string, skillId: string): Promise<void> {
  if (!(await libraryDirectoryExists(root))) throw missingLibraryError(skillId);
}

export async function readSkillDocument(skillRoot: string): Promise<string> {
  return (await readManifestPreview(skillRoot)).content;
}

export async function readManifestPreview(
  directory: string,
): Promise<{ path: string; content: string }> {
  const path = join(directory, "SKILL.md");
  const content = await FsNative.readLimitedTextFile(path, MAX_SKILL_MD_BYTES);
  if (content === null) {
    throw appError("NOT_FOUND", "SKILL.md was not found in this directory entry");
  }
  return { path, content };
}
