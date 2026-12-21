// Antigravity親の受信口（CLI/デスクトップ共通、Sidecarは使わない）。
// PostToolUse hookがMCP呼び出しとconversationIdを結び、PreInvocation/Stop hookが結合済みの回答を会話へ差し込む（injectSteps / decision:"continue"）。
// 眠っている会話は `agy --conversation <id> -p` で起こし、起きた最初のPreInvocationが回答を差し込む。
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { withoutBom, writeJson0600 } from "./files.js";
import { withDeliveryEffect } from "./delivery-effect.js";
import { AntigravityDeliveryError } from "./errors.js";
import { antigravityHookRoot, type ProductProfile } from "./profile.js";
import { processExists, processIsRunning, readProcessIdentities } from "./process.js";
import { commandNamesFile } from "./hook-setup.js";
import { pathVariable, resolveAbsoluteOnPath } from "./executable-path.js";

const deliveryIdSchema = z.uuid();
const conversationIdSchema = z.uuid();

export const antigravityParentSchema = z.object({
  kind: z.literal("antigravity"),
  hook_root: z.string(),
  conversation_id: conversationIdSchema.optional(),
}).strict();
export type AntigravityParent = z.infer<typeof antigravityParentSchema>;

export interface AntigravityCallCorrelation {
  tool_name: string;
  args: unknown;
}

/** Antigravity 2.0 / CLI / IDE がMCPのinitializeで名乗るclient名を判定する。 */
export function isAntigravityMcpClient(clientName: string | undefined): boolean {
  if (clientName === undefined) return false;
  const normalized = clientName.trim().toLowerCase();
  return normalized === "antigravity" || normalized.startsWith("antigravity-") || normalized.startsWith("antigravity ");
}

export function antigravityConfigDir(home = process.env.HOME ?? homedir()): string {
  return process.env.ANTIGRAVITY_CONFIG_DIR ?? path.join(home, ".gemini", "config");
}

export function antigravityHooksFile(home?: string): string {
  return path.join(antigravityConfigDir(home), "hooks.json");
}

export function antigravityHookGroupName(profile: ProductProfile): string {
  return `${profile.id}-steer`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function groupedHandlers(entries: unknown): unknown[] {
  return Array.isArray(entries) ? entries.flatMap(entry => record(entry) && Array.isArray(entry.hooks) ? entry.hooks : [entry]) : [];
}

/** Antigravityのhooks.jsonに当製品のPostToolUse・PreInvocation・Stop hookが全て有効な形で登録されているか。 */
export function antigravityParentHooksRegistered(profile: ProductProfile, document: unknown): boolean {
  const hookFile = profile.hooks.antigravity;
  if (!hookFile || !record(document)) return false;
  const group = document[antigravityHookGroupName(profile)];
  if (!record(group) || group.enabled === false) return false;
  return ["PostToolUse", "PreInvocation", "Stop"].every(event =>
    groupedHandlers(group[event]).some(handler =>
      record(handler) && typeof handler.command === "string" && commandNamesFile(handler.command, hookFile)));
}

export function verifyAntigravityParent(
  profile: ProductProfile,
  parent: AntigravityParent,
  options: { hooksFile?: string } = {},
): void {
  antigravityParentSchema.parse(parent);
  const unavailable = () => new AntigravityDeliveryError("ANTIGRAVITY_PARENT_HOOK_UNAVAILABLE", `The Antigravity hook is not registered. Run ${profile.setup_command}`);
  let hooksDoc: unknown;
  try { hooksDoc = JSON.parse(fs.readFileSync(options.hooksFile ?? antigravityHooksFile(), "utf8")); }
  catch { throw unavailable(); }
  if (!antigravityParentHooksRegistered(profile, hooksDoc)) throw unavailable();
}

export function antigravityParentFromRequest(
  profile: ProductProfile,
  clientName: string | undefined,
  options: { hookRoot?: string; conversationId?: string; hooksFile?: string } = {},
): AntigravityParent | null {
  if (!isAntigravityMcpClient(clientName)) return null;
  const parent: AntigravityParent = {
    kind: "antigravity",
    hook_root: options.hookRoot ?? antigravityHookRoot(profile),
    ...(options.conversationId !== undefined ? { conversation_id: conversationIdSchema.parse(options.conversationId) } : {}),
  };
  verifyAntigravityParent(profile, parent, options);
  return parent;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** MCP呼び出しとAntigravity PostToolUse hookを突き合わせるための正規化ダイジェスト。 */
export function antigravityCallDigest(toolName: string, args: unknown): string {
  return createHash("sha256")
    .update(canonicalJson({ tool_name: toolName, args: args ?? {} }))
    .digest("hex");
}

function parseMaybeJsonObject(value: unknown): unknown {
  if (typeof value !== "string") return value ?? {};
  try { return JSON.parse(value); }
  catch { return value; }
}

/**
 * AntigravityのPostToolUse入力から当製品のdispatch tool呼び出しを抽出する。
 * Eager MCP (`mcp_<server>_<tool>`) と Lazy MCP (`call_mcp_tool` + `ServerName`/`ToolName`/`Arguments`) の両方に対応する。
 */
export function extractAntigravityToolCall(
  profile: ProductProfile,
  event: Record<string, unknown>,
): { request_id: string | null; tool_name: string; args: unknown } | null {
  const toolCall = event.toolCall;
  if (!record(toolCall) || typeof toolCall.name !== "string") return null;
  const request_id = typeof toolCall.id === "string" && toolCall.id.length > 0 ? toolCall.id : null;
  const name = toolCall.name;
  const rawArgs = parseMaybeJsonObject(toolCall.args);

  if (name === "call_mcp_tool" && record(rawArgs)) {
    if (rawArgs.ServerName !== profile.mcp_server || typeof rawArgs.ToolName !== "string") return null;
    if (!profile.dispatch_tools.includes(rawArgs.ToolName)) return null;
    return { request_id, tool_name: rawArgs.ToolName, args: parseMaybeJsonObject(rawArgs.Arguments) };
  }

  for (const prefix of [`mcp_${profile.mcp_server}_`, `mcp__${profile.mcp_server}__`]) {
    if (name.startsWith(prefix)) {
      const toolName = name.slice(prefix.length);
      if (profile.dispatch_tools.includes(toolName)) {
        return { request_id, tool_name: toolName, args: rawArgs };
      }
    }
  }
  return null;
}

const STALE_PENDING_MS = 24 * 60 * 60 * 1000;
const DELIVERY_FILES = new Set(["pending.json", "bind.json", "answer.json", "claim.json", "emitted.json", "failed.json"]);

/**
 * 結合されないまま期限（既定24時間）を過ぎた未結合の単発配送置き場を掃除し、消した件数を返す。
 * 既に bind.json や answer.json がある置き場には触れない。
 */
export function sweepAntigravityPending(hookRoot: string, now: number = Date.now(), staleMs: number = STALE_PENDING_MS): number {
  const deliveriesRoot = path.join(hookRoot, "deliveries");
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(deliveriesRoot, { withFileTypes: true }); } catch { return 0; }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !deliveryIdSchema.safeParse(entry.name).success) continue;
    const dir = path.join(deliveriesRoot, entry.name);
    try {
      if (now - fs.statSync(dir).mtimeMs < staleMs) continue;
      const names = fs.readdirSync(dir);
      if (!names.every(name => DELIVERY_FILES.has(name) || name.endsWith(".tmp"))) continue;
      if (!names.includes("pending.json") || names.includes("bind.json") || names.includes("answer.json")) continue;
      if (names.some(name => now - fs.statSync(path.join(dir, name)).mtimeMs < staleMs)) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch { /* 読めない・消せない置き場は次巡へ */ }
  }
  return removed;
}

// One-shot indexes: pending/<id> (unbound) and conversations/<conv>/<id> (bound, not yet emitted/failed). The delivery directory stays
// authoritative; an entry is unlinked as soon as its delivery binds, is emitted or fails (the Cursor receiver does the same).
const pendingIndexDir = (hookRoot: string) => path.join(hookRoot, "pending");
const conversationIndexDir = (hookRoot: string, conversationId: string) => path.join(hookRoot, "conversations", conversationIdSchema.parse(conversationId));
function indexAdd(dir: string, id: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, id), "", { mode: 0o600 });
}
function indexDrop(dir: string, id: string): void { try { fs.rmSync(path.join(dir, id), { force: true }); } catch { /* best effort */ } }
function listIndex(dir: string): string[] {
  try { return fs.readdirSync(dir).filter(name => deliveryIdSchema.safeParse(name).success); } catch { return []; }
}

/** Once per hook root: index the deliveries created before the indexes existed. Idempotent, so concurrent hooks may both run it. */
function ensureHookIndexes(hookRoot: string): void {
  const marker = path.join(hookRoot, ".index-v1");
  const deliveriesRoot = path.join(hookRoot, "deliveries");
  if (!fs.existsSync(deliveriesRoot) || fs.existsSync(marker)) return;
  for (const entry of fs.readdirSync(deliveriesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !deliveryIdSchema.safeParse(entry.name).success) continue;
    const dir = path.join(deliveriesRoot, entry.name);
    if (["emitted.json", "failed.json"].some(name => fs.existsSync(path.join(dir, name)))) continue;
    const conv = boundConversation(dir);
    if (conv) indexAdd(conversationIndexDir(hookRoot, conv), entry.name);
    else if (fs.existsSync(path.join(dir, "pending.json")) && !fs.existsSync(path.join(dir, "bind.json"))) indexAdd(pendingIndexDir(hookRoot), entry.name);
  }
  fs.writeFileSync(marker, "", { mode: 0o600 });
}

const SETTLED_RETENTION_MS = 24 * 3_600_000;
const UNKNOWN_RETENTION_MS = 7 * 24 * 3_600_000;
const SWEEP_INTERVAL_MS = 10 * 60_000;
const lastSweep = new Map<string, number>();

/**
 * Removes settled one-shot deliveries: emitted, or failed with outcome_unknown=false, after 24 h. A failure whose outcome is unknown
 * keeps its evidence for 7 days. Also drops unbound pending deliveries past 24 h. At most once per interval per root; best effort.
 */
export function sweepAntigravityRetentionThrottled(hookRoot: string, now: number = Date.now()): void {
  if (now - (lastSweep.get(hookRoot) ?? 0) < SWEEP_INTERVAL_MS) return;
  lastSweep.set(hookRoot, now);
  try { sweepAntigravityPending(hookRoot, now); } catch { /* best effort */ }
  const deliveriesRoot = path.join(hookRoot, "deliveries");
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(deliveriesRoot, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !deliveryIdSchema.safeParse(entry.name).success) continue;
    const dir = path.join(deliveriesRoot, entry.name);
    try {
      let settledAt: number | null = null;
      let retention = SETTLED_RETENTION_MS;
      if (fs.existsSync(path.join(dir, "emitted.json"))) settledAt = fs.statSync(path.join(dir, "emitted.json")).mtimeMs;
      else if (fs.existsSync(path.join(dir, "failed.json"))) {
        settledAt = fs.statSync(path.join(dir, "failed.json")).mtimeMs;
        let known = false;
        try { known = JSON.parse(fs.readFileSync(path.join(dir, "failed.json"), "utf8")).outcome_unknown === false; } catch { /* unreadable: keep as unknown */ }
        if (!known) retention = UNKNOWN_RETENTION_MS;
      }
      if (settledAt === null || now - settledAt < retention) continue;
      const conv = boundConversation(dir);
      if (conv) indexDrop(conversationIndexDir(hookRoot, conv), entry.name);
      indexDrop(pendingIndexDir(hookRoot), entry.name);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* leave it for the next pass */ }
  }
}

function deliveryDir(hookRoot: string, deliveryId: string): string {
  return path.join(hookRoot, "deliveries", deliveryIdSchema.parse(deliveryId));
}

export function prepareAntigravityDelivery(
  parent: AntigravityParent,
  deliveryId: string,
  correlation?: AntigravityCallCorrelation,
): void {
  parent = antigravityParentSchema.parse(parent);
  const dir = deliveryDir(parent.hook_root, deliveryId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  if (parent.conversation_id) {
    writeJson0600(path.join(dir, "bind.json"), { conversation_id: parent.conversation_id, created_at: now });
    indexAdd(conversationIndexDir(parent.hook_root, parent.conversation_id), deliveryId);
  } else if (correlation) {
    writeJson0600(path.join(dir, "pending.json"), {
      delivery_id: deliveryId,
      tool_name: correlation.tool_name,
      args_digest: antigravityCallDigest(correlation.tool_name, correlation.args),
      created_at: now,
    });
    indexAdd(pendingIndexDir(parent.hook_root), deliveryId);
  }
  sweepAntigravityRetentionThrottled(parent.hook_root);
}

// shortcut: a turn that crashes without its Stop hook looks busy for this long, so a wake is delayed; upgrade if Antigravity gains a turn-state API.
const ACTIVE_STALE_MS = 10 * 60 * 1000;
const WAKE_TEXT = "A Steer answer for this conversation has arrived; it is attached to this turn.";

function activeFile(hookRoot: string, conversationId: string): string {
  return path.join(hookRoot, "active", `${conversationIdSchema.parse(conversationId)}.json`);
}

function wakingFile(hookRoot: string, conversationId: string): string {
  return path.join(hookRoot, "waking", `${conversationIdSchema.parse(conversationId)}.json`);
}

// The woken agy has reached a hook (or the turn ended), so the wake is over and the next sleeping moment may wake again.
function markActive(hookRoot: string, conversationId: string): void {
  const file = activeFile(hookRoot, conversationId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  fs.rmSync(wakingFile(hookRoot, conversationId), { force: true });
}

function clearActive(hookRoot: string, conversationId: string): void {
  fs.rmSync(activeFile(hookRoot, conversationId), { force: true });
  fs.rmSync(wakingFile(hookRoot, conversationId), { force: true });
}

type WakeResult = number | void;

function ownerAlive(owner: { pid?: unknown; started_identity?: unknown }): boolean {
  if (typeof owner.pid !== "number") return false;
  return typeof owner.started_identity === "string" ? processIsRunning(owner.pid, owner.started_identity) : processExists(owner.pid);
}

/** Creates waking/<conv>.json with its content already in place (link, not create-then-write). Returns false while a live waker owns it. */
function acquireWaking(file: string): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const self = readProcessIdentities([process.pid])[0]?.started_identity ?? null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ state: "spawning", pid: process.pid, started_identity: self }) + "\n", { flag: "wx", mode: 0o600 });
    try { fs.linkSync(temporary, file); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { fs.rmSync(temporary, { force: true }); }
    let owner: { pid?: unknown; started_identity?: unknown } = {};
    try { owner = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* corrupt or just removed: treated as dead */ }
    if (ownerAlive(owner)) return false;
    // Reclaim a dead owner by rename, so two reclaimers cannot remove a lock the other has just created.
    const stale = `${file}.${randomUUID()}.stale`;
    try { fs.renameSync(file, stale); fs.rmSync(stale, { force: true }); } catch { /* someone else reclaimed it */ }
  }
  return false;
}

/**
 * Wakes a conversation through the one live waker allowed per conversation. The lock is taken before admission and before agy starts,
 * so a burst of sends spawns one agy and asks admission once; the others coalesce (no admission, no spawn). Returns false when coalesced.
 * The lock names the spawned agy afterwards and is cleared by the first hook the woken agy runs; a dead owner is reclaimed.
 */
export async function wakeAntigravityOnce(hookRoot: string, conversationId: string, wake: (conversationId: string) => Promise<WakeResult>,
  admit: (action: () => Promise<WakeResult>) => Promise<WakeResult> = action => action()): Promise<boolean> {
  const file = wakingFile(hookRoot, conversationId);
  if (!acquireWaking(file)) return false;
  try {
    const pid = await admit(() => wake(conversationId));
    if (typeof pid === "number") {
      const identity = readProcessIdentities([pid])[0]?.started_identity;
      // agy that already exited has nothing left to wait for.
      if (identity) writeJson0600(file, { state: "spawned", pid, started_identity: identity });
      else fs.rmSync(file, { force: true });
    }
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
  return true;
}

/** 会話がturnの途中か。PostToolUse・PreInvocationが印を付け、Stopが外す。 */
export function antigravityConversationActive(hookRoot: string, conversationId: string, now: number = Date.now(), staleMs: number = ACTIVE_STALE_MS): boolean {
  try { return now - fs.statSync(activeFile(hookRoot, conversationId)).mtimeMs < staleMs; } catch { return false; }
}

/**
 * `agy` 実行先の絶対path。明示指定 → PATHの絶対pathのdirectory → ~/.local/bin/agy（Windowsは .exe/.cmd/.bat も）の順。見つからなければ null。
 * 素の `agy` は返さない（WindowsはCWDを先に探すので、開いたprojectに置かれたagy.exeが動いてしまう）。
 */
export function resolveAntigravityCli(options: { command?: string; home?: string; platform?: NodeJS.Platform; envPath?: string } = {}): string | null {
  if (options.command !== undefined) return options.command;
  const platform = options.platform ?? process.platform;
  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];
  const onPath = resolveAbsoluteOnPath("agy", { platform, pathValue: options.envPath ?? pathVariable(process.env, platform), bare: true,
    isFile: file => fs.existsSync(file) });
  if (onPath) return onPath;
  const localBin = path.join(options.home ?? process.env.HOME ?? homedir(), ".local", "bin");
  for (const name of names) {
    const candidate = path.join(localBin, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 眠っている会話を `agy --conversation <id> -p` で起こす。起動した所までを見て、turnの終わりは待たない
 * （起きた最初のPreInvocation hookが回答を差し込む）。起動前の欠測は outcome_unknown=false、起動後は自動再送しない。
 */
export async function wakeAntigravityConversation(conversationId: string, options: { command?: string; env?: NodeJS.ProcessEnv } = {}): Promise<number | undefined> {
  const conv = conversationIdSchema.parse(conversationId);
  return new Promise<number | undefined>((resolve, reject) => {
    const unavailable = (reason: string) => new AntigravityDeliveryError("ANTIGRAVITY_CLI_UNAVAILABLE", `Cannot start agy (${reason})`, false);
    const command = options.command ?? resolveAntigravityCli();
    if (command === null) { reject(unavailable("not found in an absolute PATH directory")); return; }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, ["--conversation", conv, "-p", WAKE_TEXT], {
        stdio: "ignore", windowsHide: true, detached: true, env: options.env ?? process.env,
      });
    } catch (error) { reject(unavailable((error as Error).message)); return; }
    child.once("error", error => reject(new AntigravityDeliveryError("ANTIGRAVITY_CLI_UNAVAILABLE", `Cannot start agy (${error.message})`, false)));
    child.once("spawn", () => { child.unref(); resolve(child.pid); });
  });
}

function boundConversation(dir: string): string | null {
  try { return conversationIdSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, "bind.json"), "utf8")).conversation_id); }
  catch { return null; }
}

export async function submitAntigravityParentAnswer(
  parent: AntigravityParent,
  deliveryId: string,
  text: string,
  timeoutMs = 86_400_000,
  profile?: ProductProfile,
  options: { wake?: (conversationId: string) => Promise<WakeResult>; pollMs?: number } = {},
): Promise<{ queued_submission_id: null }> {
  parent = antigravityParentSchema.parse(parent);
  const id = deliveryIdSchema.parse(deliveryId);
  const dir = deliveryDir(parent.hook_root, id);
  const write = () => writeJson0600(path.join(dir, "answer.json"), { delivery_id: id, text });
  if (profile) {
    await withDeliveryEffect(profile, { vendor: "antigravity", stage: "queue", delivery_ids: [id], endpoint: parent }, write);
  } else {
    write();
  }
  const wake = options.wake ?? (conv => wakeAntigravityConversation(conv));
  const deadline = Date.now() + timeoutMs;
  let woken = false;
  for (;;) {
    if (fs.existsSync(path.join(dir, "emitted.json"))) return { queued_submission_id: null };
    const failedFile = path.join(dir, "failed.json");
    if (fs.existsSync(failedFile)) {
      let parsed: { code?: unknown; message?: unknown; outcome_unknown?: unknown } = {};
      try { parsed = JSON.parse(fs.readFileSync(failedFile, "utf8")); } catch { parsed = { outcome_unknown: true }; }
      throw new AntigravityDeliveryError(
        typeof parsed.code === "string" ? parsed.code : "ANTIGRAVITY_SEND_FAILED",
        typeof parsed.message === "string" ? parsed.message : "Cannot confirm the delivery result to Antigravity",
        parsed.outcome_unknown !== false,
      );
    }
    // turn中ならhookが次のinvocationかStopで取る。turnが無い（または途中で終わった）会話だけを一度起こす。
    if (!woken) {
      const conv = parent.conversation_id ?? boundConversation(dir);
      if (conv && !antigravityConversationActive(parent.hook_root, conv)) {
        woken = true;
        try {
          await wakeAntigravityOnce(parent.hook_root, conv, wake, profile
            ? action => withDeliveryEffect(profile, { vendor: "antigravity", stage: "wake", delivery_ids: [id], endpoint: parent,
              native_context: { conversation_id: conv } }, action)
            : undefined);
        } catch (error) {
          if ((error as { outcome_unknown?: unknown } | null)?.outcome_unknown !== false) throw error;
          // Refused or not started: nothing reached the conversation. Fence the stored answer so a later PreInvocation cannot deliver it.
          const fenced = fenceAnswer(dir, id, error);
          if (fenced === "emitted") return { queued_submission_id: null };
          if (fenced === "fenced") throw error;
        }
      }
    }
    if (Date.now() >= deadline) {
      throw new AntigravityDeliveryError("ANTIGRAVITY_PARENT_DELIVERY_UNCLAIMED", "The Antigravity hook did not take the answer in time. The answer is kept stored");
    }
    await delay(options.pollMs ?? 250);
  }
}

/** Stops the hook from taking a stored answer after a definite wake refusal. "contended" means a hook already claimed it, so its result decides. */
function fenceAnswer(dir: string, deliveryId: string, error: unknown): "fenced" | "emitted" | "contended" {
  try { fs.writeFileSync(path.join(dir, "claim.json"), JSON.stringify({ by: "submit_fence", pid: process.pid, at: new Date().toISOString() }) + "\n", { flag: "wx", mode: 0o600 }); }
  catch (claimError) {
    if ((claimError as NodeJS.ErrnoException).code === "EEXIST") return fs.existsSync(path.join(dir, "emitted.json")) ? "emitted" : "contended";
    throw claimError;
  }
  // The claim can be won after another taker finished and released it: re-check, and never overwrite an existing failed.json.
  if (fs.existsSync(path.join(dir, "emitted.json"))) { fs.rmSync(path.join(dir, "claim.json"), { force: true }); return "emitted"; }
  if (fs.existsSync(path.join(dir, "failed.json"))) { fs.rmSync(path.join(dir, "claim.json"), { force: true }); return "contended"; }
  fs.rmSync(path.join(dir, "answer.json"), { force: true });
  const code = (error as { delivery_code?: unknown } | null)?.delivery_code;
  writeJson0600(path.join(dir, "failed.json"), { delivery_id: deliveryId, code: typeof code === "string" ? code : "ANTIGRAVITY_SEND_FAILED",
    message: error instanceof Error ? error.message : String(error), outcome_unknown: false, at: new Date().toISOString() });
  return "fenced";
}

function bindMatchingDelivery(hookRoot: string, conversationId: string, toolName: string, argsDigest: string, requestId: string | null): string | null {
  const deliveriesRoot = path.join(hookRoot, "deliveries");
  if (!fs.existsSync(deliveriesRoot)) return null;
  ensureHookIndexes(hookRoot);
  const pendingIndex = pendingIndexDir(hookRoot);
  const candidates: { deliveryId: string; dir: string; created_at: string }[] = [];
  for (const id of listIndex(pendingIndex)) {
    const entry = { name: id };
    const dir = path.join(deliveriesRoot, entry.name);
    const pendingFile = path.join(dir, "pending.json");
    if (!fs.existsSync(pendingFile)) { indexDrop(pendingIndex, id); continue; }
    const bound = boundConversation(dir);
    if (bound) { // a crash between bind.json and the conversation index: finish the move
      indexAdd(conversationIndexDir(hookRoot, bound), id);
      indexDrop(pendingIndex, id);
      continue;
    }
    if (fs.existsSync(path.join(dir, "bind.json"))) continue;
    try {
      const pending = z.object({
        delivery_id: deliveryIdSchema,
        tool_name: z.string(),
        args_digest: z.string(),
        created_at: z.string(),
      }).parse(JSON.parse(fs.readFileSync(pendingFile, "utf8")));
      if (pending.delivery_id === entry.name && pending.tool_name === toolName && pending.args_digest === argsDigest) {
        candidates.push({ deliveryId: entry.name, dir, created_at: pending.created_at });
      }
    } catch { /* 壊れた記録は飛ばす */ }
  }
  candidates.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  for (const candidate of candidates) {
    try {
      fs.writeFileSync(
        path.join(candidate.dir, "bind.json"),
        JSON.stringify({ conversation_id: conversationId, request_id: requestId, created_at: new Date().toISOString() }, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      indexAdd(conversationIndexDir(hookRoot, conversationId), candidate.deliveryId);
      indexDrop(pendingIndex, candidate.deliveryId);
      return candidate.deliveryId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") { indexDrop(pendingIndex, candidate.deliveryId); continue; }
      throw error;
    }
  }
  return null;
}

/** 結合済みで回答済み、まだ誰も取っていない単発配送をclaimし、この会話へ差し込む本文を返す。失敗は failed.json に残し再送しない。 */
async function takeBoundAnswers(profile: ProductProfile, hookRoot: string, conversationId: string): Promise<string[]> {
  const deliveriesRoot = path.join(hookRoot, "deliveries");
  if (!fs.existsSync(deliveriesRoot)) return [];
  ensureHookIndexes(hookRoot);
  const convIndex = conversationIndexDir(hookRoot, conversationId);
  const ready: { deliveryId: string; dir: string; text: string; at: string }[] = [];
  for (const id of listIndex(convIndex)) {
    const entry = { name: id };
    const dir = path.join(deliveriesRoot, entry.name);
    if (!fs.existsSync(dir) || ["emitted.json", "failed.json"].some(name => fs.existsSync(path.join(dir, name)))) { indexDrop(convIndex, id); continue; }
    if (!fs.existsSync(path.join(dir, "answer.json")) || fs.existsSync(path.join(dir, "claim.json"))) continue;
    try {
      const bound = z.object({ conversation_id: conversationIdSchema, created_at: z.string() }).loose().parse(JSON.parse(fs.readFileSync(path.join(dir, "bind.json"), "utf8")));
      if (bound.conversation_id !== conversationId) continue;
      const answer = z.object({ delivery_id: deliveryIdSchema, text: z.string() }).parse(JSON.parse(fs.readFileSync(path.join(dir, "answer.json"), "utf8")));
      if (answer.delivery_id === entry.name) ready.push({ deliveryId: entry.name, dir, text: answer.text, at: bound.created_at });
    } catch { /* 結合前・書き込み途中・不正JSONは次のinvocationへ */ }
  }
  ready.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const texts: string[] = [];
  for (const item of ready) {
    const claimFile = path.join(item.dir, "claim.json");
    try {
      fs.writeFileSync(claimFile, JSON.stringify({ by: "antigravity_hook", pid: process.pid, at: new Date().toISOString() }) + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    // Won the claim after another taker finished and released it: it is settled, take nothing and keep its record.
    if (["emitted.json", "failed.json"].some(name => fs.existsSync(path.join(item.dir, name)))) {
      fs.rmSync(claimFile, { force: true });
      indexDrop(convIndex, item.deliveryId);
      continue;
    }
    try {
      // 本文は戻り値（hookのstdout）でAntigravityへ渡る。stdoutの書き込み失敗までは見えないので、emittedはここで記録する。
      await withDeliveryEffect(profile, {
        vendor: "antigravity", stage: "emit", delivery_ids: [item.deliveryId],
        endpoint: { kind: "antigravity", hook_root: hookRoot, conversation_id: conversationId },
        native_context: { conversation_id: conversationId },
      }, () => undefined);
      writeJson0600(path.join(item.dir, "emitted.json"), { delivery_id: item.deliveryId, conversation_id: conversationId, by: "antigravity_hook", at: new Date().toISOString() });
      indexDrop(convIndex, item.deliveryId);
      texts.push(item.text);
    } catch (error) {
      const deliveryCode = (error as { delivery_code?: unknown } | null)?.delivery_code;
      writeJson0600(path.join(item.dir, "failed.json"), {
        delivery_id: item.deliveryId, conversation_id: conversationId,
        code: typeof deliveryCode === "string" ? deliveryCode : "ANTIGRAVITY_SEND_FAILED",
        message: error instanceof Error ? error.message : String(error),
        outcome_unknown: (error as { outcome_unknown?: unknown } | null)?.outcome_unknown === false ? false : true,
        at: new Date().toISOString(),
      });
      indexDrop(convIndex, item.deliveryId);
    } finally { fs.rmSync(claimFile, { force: true }); }
  }
  sweepAntigravityRetentionThrottled(hookRoot);
  return texts;
}

/**
 * Antigravityが起こす公式hook（PostToolUse / PreInvocation / Stop）の入口。
 * PostToolUse: dispatch toolの呼び出しをconversationIdへ結ぶ。PreInvocation: 回答を systemMessage として差し込む。
 * Stop: turnが普通に終わる時だけ、届いた回答があれば continue で続ける（USER_CANCELEDやERRORでは取らない）。
 */
export async function handleAntigravityHook(
  profile: ProductProfile,
  raw: string,
  hookRoot: string = antigravityHookRoot(profile),
  options: {
    bindChannel?: (conversationId: string, toolName: string, argsDigest: string, requestId: string | null) => string | null;
    takeChannelTexts?: (conversationId: string) => Promise<string[]>;
  } = {},
): Promise<Record<string, unknown>> {
  const { parsed, conv } = parseAntigravityHookInput(raw);
  const takeAll = async () => {
    const bound = await takeBoundAnswers(profile, hookRoot, conv);
    try { return [...bound, ...(options.takeChannelTexts ? await options.takeChannelTexts(conv) : [])]; }
    catch (error) { if (!bound.length) throw error; return bound; } // the bound answers are already marked emitted; do not lose them
  };
  switch (parsed.hookEventName) {
    case "PostToolUse": {
      markActive(hookRoot, conv);
      if (typeof parsed.error === "string" && parsed.error.length > 0) return {};
      const call = extractAntigravityToolCall(profile, parsed);
      if (!call) return {};
      const digest = antigravityCallDigest(call.tool_name, call.args);
      bindMatchingDelivery(hookRoot, conv, call.tool_name, digest, call.request_id);
      options.bindChannel?.(conv, call.tool_name, digest, call.request_id);
      return {};
    }
    case "PreInvocation": {
      markActive(hookRoot, conv);
      const texts = await takeAll();
      return texts.length ? { injectSteps: texts.map(text => ({ systemMessage: { systemMessage: text } })) } : {};
    }
    case "Stop": {
      if (parsed.terminationReason === "NO_TOOL_CALL") {
        const texts = await takeAll();
        if (texts.length) { markActive(hookRoot, conv); return { decision: "continue", reason: texts.join("\n\n") }; }
      }
      clearActive(hookRoot, conv);
      return {};
    }
    default: return {};
  }
}

export const ANTIGRAVITY_HOOK_EVENTS = ["PostToolUse", "PreInvocation", "Stop"] as const;
/** Malformed hook input is a coded error (outcome_unknown=false); nothing was delivered. */
export function parseAntigravityHookInput(raw: string): { parsed: Record<string, unknown>; conv: string } {
  const invalid = (reason: string) => new AntigravityDeliveryError("ANTIGRAVITY_HOOK_INPUT_INVALID", reason, false);
  let parsed: unknown;
  try { parsed = JSON.parse(withoutBom(raw)); } catch { throw invalid("The hook input is not valid JSON"); }
  if (!record(parsed) || Array.isArray(parsed)) throw invalid("The hook input must be a JSON object");
  const conversation = conversationIdSchema.safeParse(parsed.conversationId);
  if (!conversation.success) throw invalid("The hook input has no valid conversationId");
  if (!(ANTIGRAVITY_HOOK_EVENTS as readonly unknown[]).includes(parsed.hookEventName)) throw invalid("The hook input has an unsupported hookEventName");
  return { parsed, conv: conversation.data };
}
