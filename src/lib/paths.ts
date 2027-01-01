import { homedir, platform } from "os";
import { normalize, parse, join } from "path";
import { StoreNative, type DataDirectory } from "skills-manager-nsh-native";

export const isWindows = platform() === "windows";
const SEP = isWindows ? "\\" : "/";

/** Lexically normalizes a path the way the native layer displays paths. */
export function normalizePath(input: string): string {
  const stripped = stripVerbatim(input);
  if (stripped.length === 0) {
    return "";
  }
  const normalized = normalize(stripped);
  const root = parse(normalized).root;
  let end = normalized.length;
  while (end > root.length) {
    const character = normalized[end - 1];
    if (character === SEP || (isWindows && character === "/")) {
      end -= 1;
    } else {
      break;
    }
  }
  return normalized.slice(0, end);
}

export function displayPath(input: string): string {
  return normalizePath(input);
}

/** The comparison key the native layer uses for paths and directory names. */
export function rootKey(value: string): string {
  const unified = value.replace(/\\/g, "/");
  return isWindows ? unified.toLowerCase() : unified;
}

export function pathKey(path: string): string {
  return rootKey(normalizePath(path));
}

export function nameKey(name: string): string {
  return rootKey(name);
}

export function homeDirectory(): string {
  return displayPath(homedir());
}

let activeDirectory: string | undefined;

export async function openDataDirectory(): Promise<DataDirectory> {
  const directory = await StoreNative.openDataDirectory();
  activeDirectory = directory.current;
  return directory;
}

export function appDataDirectory(): string {
  const dir = activeDirectory ?? process.dataDir;
  if (dir === null || dir === "") {
    throw new Error("application data directory is unavailable");
  }
  return displayPath(dir);
}

export function joinHome(home: string, relative: string): string {
  const segments = relative.split("/").filter((segment) => segment.length > 0);
  return displayPath(join(home, ...segments));
}

/** The last non-empty segment of a slash- or backslash-separated path. */
export function pathBaseName(path: string): string {
  const segments = path.split(/[\\/]/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? path;
}

/** Returns the direct child name when `candidate` is a direct child of `root`. */
export function directChildName(root: string, candidate: string): string | null {
  const normalizedRoot = normalizePath(root);
  const normalizedCandidate = normalizePath(candidate);
  if (normalizedCandidate.length === 0) {
    return null;
  }
  const rootWithSeparator = normalizedRoot.endsWith(SEP)
    ? normalizedRoot
    : normalizedRoot + SEP;
  const comparableRoot = isWindows ? rootWithSeparator.toLowerCase() : rootWithSeparator;
  const comparableCandidate = isWindows
    ? normalizedCandidate.toLowerCase()
    : normalizedCandidate;
  if (!comparableCandidate.startsWith(comparableRoot)) {
    return null;
  }
  const remainder = normalizedCandidate.slice(rootWithSeparator.length);
  if (
    remainder.length === 0 ||
    remainder === "." ||
    remainder === ".." ||
    remainder.includes(SEP) ||
    (isWindows && remainder.includes("/"))
  ) {
    return null;
  }
  return remainder;
}

function stripVerbatim(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${value.slice(8)}`;
  }
  if (value.startsWith("\\\\?\\") || value.startsWith("\\??\\")) {
    return value.slice(4);
  }
  return value;
}
