// Claude Code・Cursorの設定ファイルへ、製品の配送hookを登録・解除する。他製品やユーザーのhookと順序は保つ。
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SetupError } from "./errors.js";
import type { ProductProfile } from "./profile.js";

/** hookを起動するNodeと、製品が同梱するhook入口の絶対path。 */
export type HookRuntime = { command: string; script: string; args?: readonly string[] };
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** 引数の末尾が製品のhook入口と同じファイル名か。path区切りまで見るので、名前の一部だけ重なる他製品を拾わない。 */
function endsWithFile(value: string, file: string): boolean {
  return value === file || value.endsWith(`/${file}`) || value.endsWith(`\\${file}`);
}

function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `'${value.replace(/'/g, "''")}'`;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Claude Codeの設定へ書くhookのcommand。shellを通す形で書く。
 * `args`を付ける直接起動の形は、同じ設定を読むGrokが`args`を落として`command`だけを動かす（nodeが入力のJSONをscriptとして読んで失敗する）。
 * - POSIX: `sh -c`で動く。`exec`でshをnodeへ置き換え、Claude Codeをhookの直接の親に保つ。
 * - Windows: PowerShellで動かす（GrokもPowerShellで動かす）。PowerShellは終了codeを0か1へ丸めるので、asyncRewakeの2をそのまま返す。
 *   `$LASTEXITCODE`とは書かない。Grokが`$名前`を環境変数として読み、未設定としてhookを動かさない。
 */
export function claudeParentHookCommand(hook: HookRuntime, platform: NodeJS.Platform = process.platform): { command: string; shell?: "powershell" } {
  const words = [hook.command, hook.script, ...(hook.args ?? [])].map(value => shellQuote(value, platform)).join(" ");
  if (platform === "win32") return { command: `& ${words}; exit (Get-Variable LASTEXITCODE -ValueOnly)`, shell: "powershell" };
  return { command: `exec ${words}` };
}

export function claudeParentHookEntries(profile: ProductProfile, hook: HookRuntime, platform: NodeJS.Platform = process.platform): Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> {
  const command = { type: "command", ...claudeParentHookCommand(hook, platform) };
  const matcher = `^mcp__${profile.mcp_server}__(${profile.dispatch_tools.join("|")})$`;
  return {
    PreToolUse: [{ matcher, hooks: [{ ...command, timeout: 15 }] }],
    PostToolUse: [{ matcher, hooks: [{ ...command, asyncRewake: true, timeout: 86400 }] }],
    // 長く続く受信（channel）では、turnが終わるたびに待機を張り直す。
    // 会話の始まり（SessionStart）でも張る。Claude Codeが起動し直して同じ会話を再開した時、番が1つも回らないうちから、
    // 前のprocessが開いたchannelの本文を受け取れる。開いているchannelの無い会話では、何もせず終わる。
    ...(profile.channels ? {
      Stop: [{ hooks: [{ ...command, asyncRewake: true, timeout: 86400 }] }],
      SessionStart: [{ hooks: [{ ...command, asyncRewake: true, timeout: 86400 }] }],
    } : {}),
    SessionEnd: [{ hooks: [{ ...command, timeout: 15 }] }],
  };
}

/** 無くても配送が成り立つevent。0.4.1までの登録には無いので、登録の確認では求めない（次のsetupで足される）。 */
const OPTIONAL_CLAUDE_EVENTS = new Set(["SessionStart"]);

export function mergeClaudeParentHooks(profile: ProductProfile, file: string, hook: HookRuntime): "configured" | "unchanged" {
  const target = existsSync(file) ? realpathSync(file) : file;
  let current: Record<string, unknown> = {};
  if (existsSync(target)) {
    try { current = JSON.parse(readFileSync(target, "utf8")); }
    catch { throw new SetupError("config_invalid", "Cannot read the Claude hook settings JSON"); }
  }
  if (!record(current) || (current.hooks !== undefined && !record(current.hooks))) {
    throw new SetupError("config_invalid", "The Claude hooks settings must be an object");
  }
  if (current.disableAllHooks === true) throw new SetupError("claude_parent_hooks_disabled", "Claude hooks are disabled. Set disableAllHooks to false, then run setup");
  const hooks = { ...current.hooks as Record<string, unknown> | undefined };
  for (const [event, additions] of Object.entries(claudeParentHookEntries(profile, hook))) {
    const previous = hooks[event] ?? [];
    if (!Array.isArray(previous) || previous.some(group => !record(group) || !Array.isArray(group.hooks))) {
      throw new SetupError("config_invalid", `Cannot read the Claude ${event} hook format`);
    }
    // 登録済みの中身が同じなら並びごと保つ。後から他製品が足したhookより後ろへ、自分のentryを移さない。
    const owned = previous.flatMap(group => (group.hooks as unknown[]).filter(entry => isClaudeParentHook(profile, entry)));
    if (owned.length === additions.flatMap(group => group.hooks).length
      && additions.every(addition => previous.some(group => isDeepStrictEqual(group, addition)))) continue;
    // 他製品のhookとmatcherはそのまま保ち、当製品の専用entryだけを更新する。
    const retained = previous.map(group => ({ ...group, hooks: (group.hooks as unknown[]).filter(entry => !isClaudeParentHook(profile, entry))
    })).filter(group => group.hooks.length > 0);
    hooks[event] = [...retained, ...additions];
  }
  const next = { ...current, hooks };
  if (isDeepStrictEqual(current, next)) return "unchanged";
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${profile.id}-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (existsSync(target)) copyFileSync(target, `${target}${profile.backup_suffix}`);
    renameSync(temporary, target);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  if (!isDeepStrictEqual(JSON.parse(readFileSync(target, "utf8")), next)) {
    throw new SetupError("config_readback_failed", "The Claude hook registration read-back does not match");
  }
  return "configured";
}

/** 当製品のhookか。0.1系が書いた直接起動の形（`args[0]`が入口）と、今の形（`command`が入口を指す）の両方を数える。 */
function isClaudeParentHook(profile: ProductProfile, hook: unknown): hook is Record<string, unknown> {
  if (!record(hook) || hook.type !== "command") return false;
  if (Array.isArray(hook.args)) return typeof hook.args[0] === "string" && endsWithFile(hook.args[0], profile.hooks.claude);
  return typeof hook.command === "string" && commandNamesFile(hook.command, profile.hooks.claude);
}

/** 引用符で囲んだ語を取り出す。`claudeParentHookCommand`が書いた行を読み戻すためのもので、PowerShellの行は`''`、shの行は`'"'"'`を引用符に戻す。 */
function quotedWords(command: string): string[] {
  const powershell = command.startsWith("& ");
  const pattern = powershell ? /'((?:[^']|'')*)'/gu : /'((?:[^']|'"'"')*)'/gu;
  return [...command.matchAll(pattern)].map(match => powershell ? match[1].replace(/''/g, "'") : match[1].replace(/'"'"'/g, "'"));
}

function ownedClaudeParentHooks(profile: ProductProfile, document: unknown, event: string): Record<string, unknown>[] {
  const hooks = record(document) && record(document.hooks) ? document.hooks[event] : undefined;
  if (!Array.isArray(hooks)) return [];
  return hooks.flatMap(group => record(group) && Array.isArray(group.hooks) ? group.hooks : []).filter(entry => isClaudeParentHook(profile, entry));
}

/**
 * 配送に要る全てのeventに、当製品のhookがあるか（設定を読むだけ。形は旧・新のどちらでもよい）。
 * SessionStartは求めない。無い登録（0.4.1まで）でも配送は成り立ち、起動し直した会話は最初の番の終わりから受け取る。
 */
export function claudeParentHooksRegistered(profile: ProductProfile, document: unknown): boolean {
  return Object.keys(claudeParentHookEntries(profile, { command: "", script: profile.hooks.claude }))
    .filter(event => !OPTIONAL_CLAUDE_EVENTS.has(event))
    .every(event => ownedClaudeParentHooks(profile, document, event).length > 0);
}

/** 登録済みの当製品のhookが指す入口のpath。入口のfileが残っているかを製品が確かめるために使う。 */
export function claudeParentHookScripts(profile: ProductProfile, document: unknown): string[] {
  return Object.keys(claudeParentHookEntries(profile, { command: "", script: profile.hooks.claude })).flatMap(event =>
    ownedClaudeParentHooks(profile, document, event).flatMap(hook => {
      const words = Array.isArray(hook.args) ? hook.args.filter((arg): arg is string => typeof arg === "string") : quotedWords(String(hook.command));
      return words.filter(word => endsWithFile(word, profile.hooks.claude));
    }));
}

/** hookを持たない旧版へ戻す前に、当製品の登録だけを除く。 */
export function removeClaudeParentHooks(profile: ProductProfile, file: string): "removed" | "unchanged" {
  if (!existsSync(file)) return "unchanged";
  const target = realpathSync(file);
  const current = JSON.parse(readFileSync(target, "utf8"));
  if (!record(current) || (current.hooks !== undefined && !record(current.hooks))) {
    throw new SetupError("config_invalid", "Cannot read the Claude hook settings");
  }
  if (current.hooks === undefined) return "unchanged";
  const hooks = { ...current.hooks as Record<string, unknown> | undefined };
  for (const event of ["PreToolUse", "PostToolUse", "Stop", "SessionStart", "SessionEnd"]) {
    if (hooks[event] === undefined) continue;
    if (!Array.isArray(hooks[event])) throw new SetupError("config_invalid", "Cannot read the Claude hook settings");
    hooks[event] = (hooks[event] as unknown[]).map(group => {
      if (!record(group) || !Array.isArray(group.hooks)) throw new SetupError("config_invalid", "Cannot read the Claude hook settings");
      return { ...group, hooks: group.hooks.filter(entry => !isClaudeParentHook(profile, entry)) };
    }).filter(group => group.hooks.length > 0);
  }
  const next = { ...current, hooks };
  if (isDeepStrictEqual(current, next)) return "unchanged";
  const temporary = `${target}.${profile.id}-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    copyFileSync(target, `${target}${profile.backup_suffix}`);
    renameSync(temporary, target);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  if (!isDeepStrictEqual(JSON.parse(readFileSync(target, "utf8")), next)) throw new SetupError("config_readback_failed", "The Claude hook removal read-back does not match");
  return "removed";
}

export function cursorParentHookCommand(hook: HookRuntime): string {
  const command = [hook.command, hook.script, ...(hook.args ?? [])].map(value => shellQuote(value)).join(" ");
  return process.platform === "win32" ? `& ${command}` : command;
}

/**
 * commandが、その名前のfileを指しているか。名前の前はpathの区切りか引用符か空白、後ろは引用符か空白か末尾に限る。
 * 部分一致で見ると、`cursor-parent-hook.js`が他製品の`gpt-connector-cursor-parent-hook.js`にも当たり、他製品のhookを消す。
 */
export function commandNamesFile(command: string, file: string): boolean {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\\\/'"\\s])${escaped}(?:['"\\s]|$)`, "u").test(command);
}

function ownsCursorParentHook(profile: ProductProfile, hook: unknown): boolean {
  return record(hook) && typeof hook.command === "string" && commandNamesFile(hook.command, profile.hooks.cursor);
}

export function mergeCursorParentHooks(profile: ProductProfile, file: string, hook: HookRuntime): "configured" | "unchanged" {
  const target = existsSync(file) ? realpathSync(file) : file;
  let current: Record<string, unknown> = { version: 1, hooks: {} };
  if (existsSync(target)) {
    try { current = JSON.parse(readFileSync(target, "utf8")); }
    catch { throw new SetupError("config_invalid", "Cannot read the Cursor hook settings JSON"); }
  } else {
    try {
      if (lstatSync(file).isSymbolicLink()) throw new SetupError("config_invalid", "The target of the Cursor hooks settings symlink does not exist");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (!record(current) || (current.hooks !== undefined && !record(current.hooks))) {
    throw new SetupError("config_invalid", "The Cursor hooks settings must be an object");
  }
  const hooks = { ...(current.hooks as Record<string, unknown> | undefined) };
  const entry = { command: cursorParentHookCommand(hook), timeout: 15 };
  for (const event of ["afterMCPExecution", "postToolUse"]) {
    const previous = hooks[event] ?? [];
    if (!Array.isArray(previous)) throw new SetupError("config_invalid", `Cannot read the Cursor ${event} hook format`);
    const retained = previous.filter(hook => !ownsCursorParentHook(profile, hook));
    const owned = previous.filter(hook => ownsCursorParentHook(profile, hook));
    if (owned.length === 1 && isDeepStrictEqual(owned[0], entry) && retained.length + 1 === previous.length) continue;
    const index = previous.findIndex(hook => ownsCursorParentHook(profile, hook));
    hooks[event] = index < 0 ? [...retained, entry] : previous.map((hook, i) => i === index ? entry : hook).filter((hook, i) => i === index || !ownsCursorParentHook(profile, hook));
  }
  const next = { ...current, version: current.version ?? 1, hooks };
  if (isDeepStrictEqual(current, next)) return "unchanged";
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${profile.id}-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (existsSync(target)) copyFileSync(target, `${target}${profile.backup_suffix}`);
    renameSync(temporary, target);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  if (!isDeepStrictEqual(JSON.parse(readFileSync(target, "utf8")), next)) {
    throw new SetupError("config_readback_failed", "The Cursor hook registration read-back does not match");
  }
  return "configured";
}

export function removeCursorParentHooks(profile: ProductProfile, file: string): "removed" | "unchanged" {
  if (!existsSync(file)) return "unchanged";
  const target = realpathSync(file);
  const current = JSON.parse(readFileSync(target, "utf8"));
  if (!record(current) || (current.hooks !== undefined && !record(current.hooks))) {
    throw new SetupError("config_invalid", "Cannot read the Cursor hook settings");
  }
  if (current.hooks === undefined) return "unchanged";
  const hooks = { ...(current.hooks as Record<string, unknown>) };
  for (const event of ["afterMCPExecution", "postToolUse"]) {
    if (hooks[event] === undefined) continue;
    if (!Array.isArray(hooks[event])) throw new SetupError("config_invalid", "Cannot read the Cursor hook settings");
    const retained = (hooks[event] as unknown[]).filter(hook => !ownsCursorParentHook(profile, hook));
    if (retained.length) hooks[event] = retained;
    else delete hooks[event];
  }
  const next = { ...current, hooks };
  if (isDeepStrictEqual(current, next)) return "unchanged";
  const temporary = `${target}.${profile.id}-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    copyFileSync(target, `${target}${profile.backup_suffix}`);
    renameSync(temporary, target);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  if (!isDeepStrictEqual(JSON.parse(readFileSync(target, "utf8")), next)) {
    throw new SetupError("config_readback_failed", "The Cursor hook removal read-back does not match");
  }
  return "removed";
}

function cmdQuote(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

/** Antigravityのhooks.jsonへ書くcommand（Unixはsh -c、Windowsはcmd /c）。 */
export function antigravityParentHookCommand(hook: HookRuntime, platform: NodeJS.Platform = process.platform): string {
  const words = [hook.command, hook.script, ...(hook.args ?? [])];
  if (platform === "win32") return words.map(cmdQuote).join(" ");
  return words.map(value => shellQuote(value, platform)).join(" ");
}

function writeJsonAtomicWithBackup(profile: ProductProfile, target: string, next: Record<string, unknown>, errorLabel: string): void {
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${profile.id}-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (existsSync(target)) copyFileSync(target, `${target}${profile.backup_suffix}`);
    renameSync(temporary, target);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  if (!isDeepStrictEqual(JSON.parse(readFileSync(target, "utf8")), next)) {
    throw new SetupError("config_readback_failed", `The read-back of ${errorLabel} does not match`);
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Antigravityの `~/.gemini/config/hooks.json` へ当製品のPostToolUse・PreInvocation・Stop hookを登録する。
 * 他の名前付きグループ（例: `aiterm-native` や利用者hook）はそのまま保持する。
 */
export function mergeAntigravityParentHooks(
  profile: ProductProfile,
  file: string,
  hook: HookRuntime,
  platform: NodeJS.Platform = process.platform,
): "configured" | "unchanged" {
  const target = existsSync(file) ? realpathSync(file) : file;
  let current: Record<string, unknown> = {};
  if (existsSync(target)) {
    try { current = JSON.parse(readFileSync(target, "utf8")); }
    catch { throw new SetupError("config_invalid", "Cannot read the Antigravity hook settings JSON"); }
  } else {
    try {
      if (lstatSync(file).isSymbolicLink()) throw new SetupError("config_invalid", "The target of the Antigravity hooks settings symlink does not exist");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (!record(current)) throw new SetupError("config_invalid", "The Antigravity hooks settings must be an object");
  const server = escapeRegex(profile.mcp_server);
  const tools = profile.dispatch_tools.map(escapeRegex).join("|");
  const matcher = `^(mcp_${server}_(${tools})|mcp__${server}__(${tools})|call_mcp_tool)$`;
  const groupName = `${profile.id}-steer`;
  const handler = { type: "command", command: antigravityParentHookCommand(hook, platform), timeout: 15 };
  // PostToolUseは入れ子（matcher付き）、PreInvocation・Stopは直に並べる（Antigravity内蔵のhooks仕様と実機のaiterm-nativeの形）。
  const group = { PostToolUse: [{ matcher, hooks: [handler] }], PreInvocation: [handler], Stop: [handler] };
  const next = { ...current, [groupName]: group };
  if (isDeepStrictEqual(current, next)) return "unchanged";
  writeJsonAtomicWithBackup(profile, target, next, "Antigravity hook registration");
  return "configured";
}

/** Antigravityのhooks.jsonから当製品のSteerグループだけを除く。 */
export function removeAntigravityParentHooks(profile: ProductProfile, file: string): "removed" | "unchanged" {
  if (!existsSync(file)) return "unchanged";
  const target = realpathSync(file);
  let current: unknown;
  try { current = JSON.parse(readFileSync(target, "utf8")); }
  catch { throw new SetupError("config_invalid", "Cannot read the Antigravity hook settings JSON"); }
  if (!record(current)) throw new SetupError("config_invalid", "Cannot read the Antigravity hook settings");
  const groupName = `${profile.id}-steer`;
  if (!(groupName in current)) return "unchanged";
  const next = { ...current };
  delete next[groupName];
  writeJsonAtomicWithBackup(profile, target, next, "Antigravity hook removal");
  return "removed";
}
