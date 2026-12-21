// Codexの実行ファイルとCODEX_HOMEの解決。Desktopが同梱するCLIは更新のたびに場所が変わることがあるので、
// setupで保存した場所が消えていたら、使う時点で同じ順（公式Desktop、無ければCodex CLI）で探し直す。探せなければ理由付きで止める。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CodexDeliveryError, SetupError } from "./errors.js";
import { liveNodeExecutable } from "./setup-node.js";
import { pathVariable, resolveAbsoluteOnPath } from "./executable-path.js";
import { writeHookJson } from "./files.js";
import { codexHookDirectory, type ProductProfile } from "./profile.js";
import { windowsPowerShellSync } from "./windows.js";
import type { CodexHookConfig } from "./codex-hook-state.js";

const isWin = process.platform === "win32";
// 実行ファイルの指定誤り。配送の受付前なので、配送のエラーではなく設定のエラーとして返す。
class ExecutableError extends Error {
  readonly code = 2;
}

export function realCodexHome(): string {
  return process.env.CODEX_HOME || path.join(process.env.HOME ?? os.homedir(), ".codex");
}

function isUsableExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (isWin) return /\.(?:exe|cmd|bat|com)$/i.test(candidate);
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isUsableAgentExecutableFile(candidate: string): boolean {
  if (!isWin) return isUsableExecutableFile(candidate);
  if (/^[A-Za-z]:[\\/]/.test(candidate) && /\.(?:exe|com|cmd|bat)$/i.test(candidate)) return isUsableExecutableFile(candidate);
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveWindowsCodexShim(candidate: string): string {
  if (!isWin || !/\.(?:cmd|bat)$/i.test(candidate)) return candidate;
  const packageRoot = path.join(path.dirname(candidate), "node_modules", "@openai", "codex", "node_modules", "@openai");
  try {
    for (const platformPackage of fs.readdirSync(packageRoot).filter((name) => name.startsWith("codex-win32-"))) {
      const vendorRoot = path.join(packageRoot, platformPackage, "vendor");
      for (const target of fs.readdirSync(vendorRoot)) {
        const executable = path.join(vendorRoot, target, "bin", "codex.exe");
        if (isUsableExecutableFile(executable)) return executable;
      }
    }
  } catch {
    /* 下の明示エラーへ */
  }
  throw new ExecutableError(
    `Cannot resolve the Windows native codex.exe from the CODEX_BIN npm shim: ${candidate}.` +
      "Reinstall @openai/codex or point CODEX_BIN at codex.exe");
}

/** 通常のCodex CLI。CODEX_BIN、~/.local/bin/codex、PATHの順に探す。 */
export function resolveCodexExecutable(): string | null {
  const home = process.env.HOME ?? os.homedir();
  const fromEnv = process.env.CODEX_BIN;
  if (fromEnv) {
    if (isUsableAgentExecutableFile(fromEnv)) return resolveWindowsCodexShim(fromEnv);
    throw new ExecutableError(`The codex given by CODEX_BIN does not exist: ${fromEnv}`);
  }
  const fallback = path.join(home, ".local", "bin", "codex");
  if (isUsableAgentExecutableFile(fallback)) return resolveWindowsCodexShim(fallback);
  // where/which are not run: where searches the current directory first. Only absolute PATH directories are read (.exe .com .cmd .bat, then the bare npm shim).
  const resolved = resolveAbsoluteOnPath("codex", { pathValue: pathVariable(process.env, process.platform), bare: true, isFile: isUsableAgentExecutableFile });
  return resolved ? resolveWindowsCodexShim(resolved) : null;
}

/**
 * Codexを起こす時の環境。npm版のCodexは、nodeで動く起動役（1行目が`#!/usr/bin/env node`）で、起こす側のPATHにnodeの場所が
 * 無いと起きない（exit 127。素のsshの環境、製品の常駐process、アプリ配下のprocessはPATHが細い事がある）。
 * このprocessを動かしているnodeの場所を、PATHに無い時だけ頭へ足した写しを返す。既にあれば、並びも中身も変えない。
 */
export function codexSpawnEnv(env: NodeJS.ProcessEnv = process.env, node = liveNodeExecutable(), platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  // Windowsの環境変数名は大文字小文字を区別しない（`Path`で入っている事が多い）。
  const key = Object.keys(env).find(name => windows ? name.toLowerCase() === "path" : name === "PATH") ?? "PATH";
  const delimiter = windows ? ";" : ":";
  const directory = (windows ? path.win32 : path.posix).dirname(node);
  const current = env[key] ?? "";
  const listed = current.split(delimiter).some(part => windows ? part.toLowerCase() === directory.toLowerCase() : part === directory);
  return listed ? env : { ...env, [key]: current ? `${directory}${delimiter}${current}` : directory };
}

function command(executable: string, args: string[]): string {
  const result = spawnSync(executable, args, { encoding: "utf8", timeout: 15_000, env: codexSpawnEnv(), windowsHide: true });
  if (result.error || result.status !== 0) throw new SetupError("codex_steer_setup_failed", `Cannot run ${path.basename(executable)}`);
  return result.stdout.trim();
}

/**
 * Desktopが同梱するCodex CLI。2026-09のChatGPT.appは`Contents/Resources/codex`から
 * `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`へ移した（macbook実測）。
 */
export function desktopBundledCodex(app: string): string | null {
  const layouts = [
    path.join(app, "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
    path.join(app, "Contents", "Resources", "codex"),
  ];
  return layouts.find(file => fs.existsSync(file)) ?? null;
}

// OpenAI's Developer ID team (macbook, 2026-12: `Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)`). `codesign --verify --strict` alone passes
// any self-signed bundle, so the signer is pinned with a code requirement (Apple anchor, Developer ID CA, Developer ID Application leaf, team OU).
const OPENAI_TEAM_ID = "2DC432GLL2";
const DEVELOPER_ID_CHAIN = `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "${OPENAI_TEAM_ID}"`;
export const CODEX_DESKTOP_APP_REQUIREMENT = `=identifier "com.openai.codex" and ${DEVELOPER_ID_CHAIN}`;
export const CODEX_DESKTOP_BINARY_REQUIREMENT = `=${DEVELOPER_ID_CHAIN}`;

type DesktopRun = (file: string, args: string[]) => { status: number | null; stdout?: string | null };

/** The file system facts the install-location check reads (injected in tests). */
export interface InstallTrustFs {
  realpath(file: string): string;
  stat(file: string): { uid: number; gid: number; mode: number };
  uid: number;
}
const hostTrustFs: InstallTrustFs = { realpath: file => fs.realpathSync(file), stat: file => fs.statSync(file), uid: process.getuid?.() ?? -1 };
const MACOS_ADMIN_GID = 80;

/**
 * Whether only root, an administrator or the current user can have put `file` where it is. Its real path and every ancestor up to `/` must not be
 * world-writable and not group-writable (except root:admin, the mode of /Applications), and must be owned by root or this user.
 * One addition: when every ancestor above the outermost `.app` is root-owned (so only an administrator could install there), the `.app` and
 * everything inside it may also be owned by the administrator who installed it (on a Mac with several accounts, an admin drags ChatGPT.app into
 * /Applications and a standard account runs Steer); inside the bundle group-write is allowed for the admin group only.
 * A validly signed copy that another user placed in /Users/Shared or their own directory still fails.
 */
export function trustedInstallLocation(file: string, trust: InstallTrustFs = hostTrustFs): boolean {
  try {
    const chain: { name: string; uid: number; gid: number; mode: number }[] = [];
    for (let current = trust.realpath(file); ; ) {
      chain.unshift({ name: path.basename(current), ...trust.stat(current) });
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const worldWritable = (entry: { mode: number }) => (entry.mode & 0o002) !== 0;
    const groupWritable = (entry: { mode: number }) => (entry.mode & 0o020) !== 0;
    const strict = (entry: { uid: number; gid: number; mode: number }, owners: number[]) =>
      owners.includes(entry.uid) && !worldWritable(entry) && (!groupWritable(entry) || (entry.uid === 0 && entry.gid === MACOS_ADMIN_GID));
    const app = chain.findIndex(entry => /\.app$/i.test(entry.name));
    const above = app < 0 ? chain : chain.slice(0, app);
    if (!above.every(entry => strict(entry, [0, trust.uid]))) return false;
    if (app < 0) return true;
    const inside = chain.slice(app);
    const adminOnly = above.every(entry => entry.uid === 0);
    const installer = inside[0].uid;
    return inside.every(entry => adminOnly
      ? [0, trust.uid, installer].includes(entry.uid) && !worldWritable(entry) && (!groupWritable(entry) || entry.gid === MACOS_ADMIN_GID)
      : strict(entry, [0, trust.uid]));
  } catch { return false; }
}
const runDesktopTool: DesktopRun = (file, args) => spawnSync(file, args, { encoding: "utf8", timeout: 10_000, windowsHide: true });

/** macOSの公式Codex Desktopが同梱するCLI。OpenAIの署名（app と同梱CLIの両方）を、数える前・実行する前に確かめ、版を確かめる。 */
export function findDesktopBinary(run: DesktopRun = runDesktopTool, versionOf: (binary: string) => string = binary => command(binary, ["--version"]),
  trusted: (file: string) => boolean = file => trustedInstallLocation(file)): string {
  const search = run("/usr/bin/mdfind", ["kMDItemCFBundleIdentifier == 'com.openai.codex'"]);
  const candidates = [...new Set(["/Applications/Codex.app", "/Applications/ChatGPT.app", ...(search.status === 0 ? (search.stdout ?? "").trim().split("\n") : [])])];
  const signed = (file: string, requirement: string) => run("/usr/bin/codesign", ["--verify", "--strict", "-R", requirement, file]).status === 0;
  const found = candidates.flatMap(app => {
    const binary = app ? desktopBundledCodex(app) : null;
    if (!binary) return [];
    // Before anything is run or counted: a copy in a directory another user can write is not a candidate.
    if (!trusted(app) || !trusted(binary)) return [];
    const result = run("/usr/libexec/PlistBuddy", ["-c", "Print:CFBundleIdentifier", path.join(app, "Contents", "Info.plist")]);
    if (result.status !== 0 || (result.stdout ?? "").trim() !== "com.openai.codex") return [];
    // A bundle not signed by OpenAI is neither counted nor run, so it cannot hide or replace the official one.
    return signed(app, CODEX_DESKTOP_APP_REQUIREMENT) && signed(binary, CODEX_DESKTOP_BINARY_REQUIREMENT) ? [binary] : [];
  });
  if (found.length !== 1) throw new SetupError("codex_desktop_not_identified", "Cannot identify a single Codex Desktop install location");
  const binary = found[0];
  const version = versionOf(binary);
  const match = /codex-cli (\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match || (Number(match[1]) === 0 && Number(match[2]) < 154)) {
    throw new SetupError("codex_version_unsupported", "Steer needs Codex Desktop bundling Codex CLI 0.154 or later");
  }
  return binary;
}

export function findWindowsCodexCache(resources: string, cache: string): string {
  // Desktopが展開した4実行fileを配布元と照合する。展開・更新はDesktop自身が所有する。
  const names = ["codex.exe", "codex-code-mode-host.exe", "codex-windows-sandbox-setup.exe", "codex-command-runner.exe"];
  const digest = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const expected = names.map(name => digest(path.join(resources, name)));
  const found = (fs.existsSync(cache) ? fs.readdirSync(cache, { withFileTypes: true }) : [])
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && /^[0-9a-f]{16}$/.test(entry.name))
    .filter(entry => names.every((name, index) => {
      const file = path.join(cache, entry.name, name);
      return fs.existsSync(file) && digest(file) === expected[index];
    }));
  if (found.length !== 1) throw new SetupError("codex_desktop_runtime_unavailable", "Cannot identify the executable the current Codex Desktop unpacked. Start the official Desktop and rerun setup.");
  return path.join(cache, found[0]!.name, "codex.exe");
}

/** Windowsの公式Codex Desktop（MSIX）が展開したCLI。 */
export function findWindowsCodexBinary(): string {
  const resources = windowsPowerShellSync(`
$packages = @(Get-AppxPackage -Name OpenAI.Codex)
if ($packages.Count -ne 1) { throw 'Cannot identify a single official Codex Desktop' }
Join-Path $packages[0].InstallLocation 'app/resources'`,
  () => new CodexDeliveryError("CODEX_WINDOWS_OPERATION_FAILED", "Cannot read the Windows Steer settings and connection info"));
  const value = findWindowsCodexCache(resources, path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "OpenAI", "Codex", "bin"));
  const result = spawnSync(value, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (result.error || result.status !== 0) throw new SetupError("codex_binary_unavailable", "Cannot start the official Codex Desktop executable.");
  const match = /codex-cli (\d+)\.(\d+)\.(\d+)/.exec(result.stdout ?? "");
  if (result.status !== 0 || !match || (Number(match[1]) === 0 && Number(match[2]) < 154)) throw new SetupError("codex_version_unsupported", "Cannot confirm the CLI supported by the official Codex Desktop.");
  return value;
}

/** CLIが対応する最低版（公式キューとhookの取込み）。 */
function assertSteerVersion(executable: string, subject: string): void {
  const result = spawnSync(executable, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 15_000, env: codexSpawnEnv() });
  if (result.error || result.status !== 0) throw new SetupError("codex_binary_unavailable", `Cannot start ${subject}`);
  const match = /codex-cli (\d+)\.(\d+)\.(\d+)/.exec(result.stdout ?? "");
  if (!match || (Number(match[1]) === 0 && Number(match[2]) < 154)) {
    throw new SetupError("codex_version_unsupported", `Steer needs Codex CLI 0.154 or later with the official queue and hooks (${subject})`);
  }
}

/** Linuxの公式Codex Desktop（deb・rpm）が同梱するCLI。 */
export function findLinuxDesktopBinary(candidates = ["/usr/lib/chatgpt/resources/codex", "/opt/ChatGPT/resources/codex"]): string {
  const found = candidates.filter(file => fs.existsSync(file));
  if (found.length !== 1) throw new SetupError("codex_desktop_not_identified", "Cannot identify a single Codex Desktop install location");
  assertSteerVersion(found[0], "The CLI bundled with Codex Desktop");
  return found[0];
}

/** Desktopの無い端末で使う、通常のCodex CLI。 */
export function findCliBinary(resolve: () => string | null = resolveCodexExecutable): string {
  const binary = resolve();
  if (!binary) throw new SetupError("codex_binary_unavailable", "Neither Codex Desktop nor Codex CLI was found");
  assertSteerVersion(binary, "Codex CLI");
  return binary;
}

export type DesktopBinaryFinder = () => string;

export function platformDesktopFinder(platform = process.platform): DesktopBinaryFinder {
  return platform === "win32" ? findWindowsCodexBinary : platform === "darwin" ? findDesktopBinary : findLinuxDesktopBinary;
}

/**
 * Steerのhookが公式キューを操作するのに使うCodex。公式Desktopの同梱CLIを先に探し、Desktopが無ければ
 * 通常のCodex CLIを使う（どちらも同じ公式キューとhookを持つ）。
 */
export function findSteerBinary(desktop: DesktopBinaryFinder = platformDesktopFinder(), cli: () => string = () => findCliBinary()): string {
  try { return desktop(); }
  catch (desktopError) {
    try { return cli(); }
    catch (cliError) {
      // Desktop not identified and no CLI: report the missing install. Any other Desktop failure (too old, broken) is more specific.
      if (cliError instanceof SetupError && cliError.code === "codex_binary_unavailable" && desktopError instanceof SetupError && desktopError.code !== "codex_desktop_not_identified") throw desktopError;
      throw cliError;
    }
  }
}

/** A saved macOS app binary is checked again at every use: setup verified it once, but it can be replaced afterwards. */
function savedBinaryUsable(binary: string, platform: NodeJS.Platform, verify: (binary: string) => boolean): boolean {
  return platform !== "darwin" || !/\.app\//.test(binary) || verify(binary);
}
function verifySavedDesktopBinary(binary: string): boolean {
  return trustedInstallLocation(binary)
    && runDesktopTool("/usr/bin/codesign", ["--verify", "--strict", "-R", CODEX_DESKTOP_BINARY_REQUIREMENT, binary]).status === 0;
}

export async function currentCodexDesktopBinary(
  profile: ProductProfile,
  config: CodexHookConfig,
  options: { directory?: string; find?: DesktopBinaryFinder; exists?: (file: string) => boolean;
    platform?: NodeJS.Platform; verifySaved?: (binary: string) => boolean } = {},
): Promise<string> {
  const exists = options.exists ?? fs.existsSync;
  if (exists(config.binary) && savedBinaryUsable(config.binary, options.platform ?? process.platform, options.verifySaved ?? verifySavedDesktopBinary)) return config.binary;
  let binary: string;
  try {
    binary = (options.find ?? (() => findSteerBinary()))();
  } catch (error) {
    throw new CodexDeliveryError("CODEX_DESKTOP_BINARY_MOVED",
      `${config.binary} is gone or no longer passes the Codex Desktop checks (moved by an update, or replaced), and a new official location cannot be identified (${error instanceof Error ? error.message : String(error)}).` +
      `Start Codex Desktop, then run ${profile.codex_steer_command}`);
  }
  writeHookJson(path.join(options.directory ?? codexHookDirectory(profile), "config.json"), { ...config, binary });
  return binary;
}
