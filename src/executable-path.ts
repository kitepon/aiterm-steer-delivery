// Absolute-PATH executable lookup. On Windows, where.exe, CreateProcess and spawn("name") search the current directory before PATH,
// so a file planted in an opened project would run as the user. This lookup reads PATH itself and only looks inside absolute directories.
import { accessSync, constants, statSync } from "node:fs";
import * as path from "node:path";

const WINDOWS_EXTENSIONS = [".exe", ".com", ".cmd", ".bat"] as const;

export function regularExecutable(file: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

/** PATH of `env`: `Path` / `PATH` in any case on Windows, `PATH` elsewhere. */
export function pathVariable(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const key = Object.keys(env).find(name => platform === "win32" ? name.toLowerCase() === "path" : name === "PATH");
  return key === undefined ? "" : env[key] ?? "";
}

/**
 * The first existing file named `base` in an absolute PATH directory. Empty, "." and other relative entries are skipped, so the current
 * directory is never searched. Windows tries .exe, .com, .cmd, .bat in that order (then the bare name when `bare` is set, for npm shims);
 * a `base` that already has one of those extensions is used as written.
 */
export function resolveAbsoluteOnPath(base: string, options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; pathValue?: string;
  bare?: boolean; isFile?: (file: string) => boolean } = {}): string | null {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const flavor = windows ? path.win32 : path.posix;
  const isFile = options.isFile ?? (file => regularExecutable(file, platform));
  const names = !windows ? [base]
    : WINDOWS_EXTENSIONS.some(extension => base.toLowerCase().endsWith(extension)) ? [base]
      : [...WINDOWS_EXTENSIONS.map(extension => base + extension), ...(options.bare ? [base] : [])];
  const value = options.pathValue ?? pathVariable(options.env ?? process.env, platform);
  for (const raw of value.split(windows ? ";" : ":")) {
    const dir = windows ? raw.trim().replace(/^"(.*)"$/u, "$1") : raw;
    // Windows: a drive or UNC root only. A rooted path without a drive (\\dir) follows the current drive.
    if (!dir || !flavor.isAbsolute(dir) || (windows && !/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(dir))) continue;
    for (const name of names) {
      const candidate = flavor.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}
