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
