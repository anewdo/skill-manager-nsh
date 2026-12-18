import { join } from "path";
import * as api from "./api";
import { appError, toAppError } from "./errors";
import { parseSkillManifest } from "./manifest";

export const MAX_SKILL_MD_BYTES = 1024 * 1024;
const MANIFEST_NAME = "SKILL.md";

/** Reads a Skill root's SKILL.md with the preview size limit. */
export async function readSkillDocument(skillRoot: string): Promise<string> {
  return readTextLimited(
    join(skillRoot, "SKILL.md"),
    MAX_SKILL_MD_BYTES,
    "SKILL.md exceeds the 1 MiB preview limit",
  );
}

/** Reads the manifest of one directory entry for an explicit preview. */
export async function readManifestPreview(
  directory: string,
): Promise<{ path: string; content: string }> {
  const manifest = await findSkillManifest(directory);
  if (manifest === null) {
    throw appError("NOT_FOUND", "SKILL.md was not found in this directory entry");
  }
  const content = await readTextLimited(
    manifest,
    MAX_SKILL_MD_BYTES,
    "SKILL.md exceeds the 1 MiB preview limit",
  );
  return { path: manifest, content };
}

async function findSkillManifest(directory: string): Promise<string | null> {
  const candidate = join(directory, MANIFEST_NAME);
  const [info] = await api.inspectPaths([candidate]);
  return info?.target_is_file === true ? candidate : null;
}

async function readTextLimited(
  path: string,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<string> {
  try {
    return await api.readTextFile(path, maxBytes);
  } catch (error) {
    const failure = toAppError(error);
    const reason =
      typeof failure.details === "object" && failure.details !== null
        ? (failure.details as Record<string, unknown>).reason
        : undefined;
    if (failure.code === "INVALID_SKILL" && reason === "too_large") {
      throw appError("INVALID_SKILL", tooLargeMessage, { details: failure.details });
    }
    if (failure.code === "INVALID_SKILL" && reason === "not_utf8") {
      throw appError("INVALID_SKILL", "SKILL.md is not UTF-8", { details: failure.details });
    }
    throw failure;
  }
}
