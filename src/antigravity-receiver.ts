// Antigravity親の受信口。PostToolUse hookでMCP呼び出しとconversationIdを結び、
// Antigravity公式Sidecarが `agentapi send-message <conversationId> -- <text>` で会話へ届ける（作業中なら差し込み、idleなら新しいturnとして起床）。
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { waitForFileState, withoutBom, writeJson0600 } from "./files.js";
import { withDeliveryEffect } from "./delivery-effect.js";
import { AntigravityDeliveryError } from "./errors.js";
import { antigravityHookRoot, type ProductProfile } from "./profile.js";
import { commandNamesFile } from "./hook-setup.js";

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

export interface AntigravityDeliverOptions {
  command?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type AntigravityDeliverFn = (conversationId: string, text: string) => Promise<void>;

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

export function antigravityConfigFile(home?: string): string {
  return path.join(antigravityConfigDir(home), "config.json");
}

export function antigravityHookGroupName(profile: ProductProfile): string {
  return `${profile.id}-steer`;
}

export function antigravitySidecarId(profile: ProductProfile): string {
  return `${profile.id}-steer`;
}

export function antigravitySidecarFile(profile: ProductProfile, home?: string): string {
  return path.join(antigravityConfigDir(home), "sidecars", antigravitySidecarId(profile), "sidecar.json");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Antigravityのhooks.jsonに当製品のPostToolUse hookが有効な形で登録されているか。 */
export function antigravityParentHooksRegistered(profile: ProductProfile, document: unknown): boolean {
  const hookFile = profile.hooks.antigravity;
  if (!hookFile || !record(document)) return false;
  const group = document[antigravityHookGroupName(profile)];
  if (!record(group) || group.enabled === false) return false;
  const postToolUse = group.PostToolUse;
  if (!Array.isArray(postToolUse)) return false;
  return postToolUse.some(entry =>
    record(entry) && Array.isArray(entry.hooks) && entry.hooks.some(handler =>
      record(handler) && typeof handler.command === "string" && commandNamesFile(handler.command, hookFile),
    ),
  );
}

/** Antigravityのconfig.jsonとsidecar.jsonで当製品のSteer Sidecarが有効になっているか。 */
export function antigravitySidecarEnabled(profile: ProductProfile, configDocument: unknown, sidecarFile: string): boolean {
  if (!fs.existsSync(sidecarFile) || !record(configDocument)) return false;
  const sidecars = configDocument.sidecars;
  if (!record(sidecars)) return false;
  const entry = sidecars[antigravitySidecarId(profile)];
  return record(entry) && entry.enabled === true;
}

export function verifyAntigravityParent(
  profile: ProductProfile,
  parent: AntigravityParent,
  options: { hooksFile?: string; configFile?: string; sidecarFile?: string } = {},
): void {
  antigravityParentSchema.parse(parent);
  const hooksFile = options.hooksFile ?? antigravityHooksFile();
  const configFile = options.configFile ?? antigravityConfigFile();
  const sidecarFile = options.sidecarFile ?? antigravitySidecarFile(profile);
  let hooksDoc: unknown;
  try { hooksDoc = JSON.parse(fs.readFileSync(hooksFile, "utf8")); }
  catch { throw new AntigravityDeliveryError("ANTIGRAVITY_PARENT_HOOK_UNAVAILABLE", `Antigravityのhookが登録されていません。${profile.setup_command}を実行してください`); }
  if (!antigravityParentHooksRegistered(profile, hooksDoc)) {
    throw new AntigravityDeliveryError("ANTIGRAVITY_PARENT_HOOK_UNAVAILABLE", `Antigravityのhookが登録されていません。${profile.setup_command}を実行してください`);
  }
  let configDoc: unknown;
  try { configDoc = JSON.parse(fs.readFileSync(configFile, "utf8")); }
  catch { throw new AntigravityDeliveryError("ANTIGRAVITY_SIDECAR_UNAVAILABLE", `AntigravityのSteer Sidecarが有効ではありません。${profile.setup_command}を実行してください`); }
  if (!antigravitySidecarEnabled(profile, configDoc, sidecarFile)) {
    throw new AntigravityDeliveryError("ANTIGRAVITY_SIDECAR_UNAVAILABLE", `AntigravityのSteer Sidecarが有効ではありません。${profile.setup_command}を実行してください`);
  }
}

export function antigravityParentFromRequest(
  profile: ProductProfile,
  clientName: string | undefined,
  options: { hookRoot?: string; conversationId?: string; hooksFile?: string; configFile?: string; sidecarFile?: string } = {},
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

/**
 * `agentapi` 実行先を解決する。
 * 明示指定 → PATH（Sidecar起動時はAntigravityが自動注入）→ `~/.gemini/antigravity-cli/bin/agentapi`（Windowsは `.exe`/`.cmd` も確認）の順。
 */
export function resolveAntigravityAgentApi(options: {
  command?: string;
  home?: string;
  platform?: NodeJS.Platform;
  envPath?: string;
} = {}): string {
  if (options.command !== undefined) return options.command;
  const platform = options.platform ?? process.platform;
  const names = platform === "win32" ? ["agentapi.exe", "agentapi.cmd", "agentapi"] : ["agentapi"];
  const envPath = options.envPath ?? process.env.PATH ?? "";
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      if (fs.existsSync(path.join(dir, name))) return "agentapi";
    }
  }
  const home = options.home ?? process.env.HOME ?? homedir();
  const cliBin = path.join(home, ".gemini", "antigravity-cli", "bin");
  for (const name of names) {
    const candidate = path.join(cliBin, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return "agentapi";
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
  } else if (correlation) {
    writeJson0600(path.join(dir, "pending.json"), {
      delivery_id: deliveryId,
      tool_name: correlation.tool_name,
      args_digest: antigravityCallDigest(correlation.tool_name, correlation.args),
      created_at: now,
    });
  }
  try { sweepAntigravityPending(parent.hook_root); } catch { /* 掃除の失敗で依頼を止めない */ }
}

export async function submitAntigravityParentAnswer(
  parent: AntigravityParent,
  deliveryId: string,
  text: string,
  timeoutMs = 86_400_000,
  profile?: ProductProfile,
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
  let settled: { ok: true } | { ok: false; code: string; message: string; outcome_unknown: boolean };
  try {
    settled = await waitForFileState(dir, () => {
      if (fs.existsSync(path.join(dir, "emitted.json"))) return { ok: true as const };
      const failedFile = path.join(dir, "failed.json");
      if (fs.existsSync(failedFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(failedFile, "utf8"));
          return {
            ok: false as const,
            code: typeof parsed.code === "string" ? parsed.code : "ANTIGRAVITY_SEND_FAILED",
            message: typeof parsed.message === "string" ? parsed.message : "Antigravityへの配送結果を確認できません",
            outcome_unknown: parsed.outcome_unknown === true,
          };
        } catch {
          return { ok: false as const, code: "ANTIGRAVITY_SEND_FAILED", message: "Antigravityへの配送結果を確認できません", outcome_unknown: true };
        }
      }
      return undefined;
    }, timeoutMs);
  } catch (error) {
    if (error instanceof Error && error.message === "WAIT_FOR_FILE_TIMEOUT") {
      throw new AntigravityDeliveryError("ANTIGRAVITY_PARENT_DELIVERY_UNCLAIMED", "Antigravity Sidecarが時間内に回答を配送しませんでした。回答は保存したままです");
    }
    throw error;
  }
  if (!settled.ok) throw new AntigravityDeliveryError(settled.code, settled.message, settled.outcome_unknown);
  return { queued_submission_id: null };
}

function bindMatchingDelivery(hookRoot: string, conversationId: string, toolName: string, argsDigest: string, requestId: string | null): string | null {
  const deliveriesRoot = path.join(hookRoot, "deliveries");
  if (!fs.existsSync(deliveriesRoot)) return null;
  const candidates: { deliveryId: string; dir: string; created_at: string }[] = [];
  for (const entry of fs.readdirSync(deliveriesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !deliveryIdSchema.safeParse(entry.name).success) continue;
    const dir = path.join(deliveriesRoot, entry.name);
    const pendingFile = path.join(dir, "pending.json");
    if (!fs.existsSync(pendingFile) || fs.existsSync(path.join(dir, "bind.json"))) continue;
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
      return candidate.deliveryId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  return null;
}

/**
 * AntigravityのPostToolUse hookから呼ぶ。toolCallの正規化ダイジェストで未結合の単発配送またはchannelをconversationIdへ結ぶ。
 * PostToolUse契約に従い、常に空object `{}` を返す（PreToolUseの権限判定へ干渉しない）。
 */
export function handleAntigravityHook(
  profile: ProductProfile,
  raw: string,
  hookRoot: string = antigravityHookRoot(profile),
  options: {
    bindChannel?: (conversationId: string, toolName: string, argsDigest: string, requestId: string | null) => string | null;
  } = {},
): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(withoutBom(raw)); }
  catch { return {}; }
  if (!record(parsed)) return {};
  if (parsed.hookEventName !== "PostToolUse") return {};
  if (typeof parsed.error === "string" && parsed.error.length > 0) return {};
  const convParsed = conversationIdSchema.safeParse(parsed.conversationId);
  if (!convParsed.success) return {};
  const call = extractAntigravityToolCall(profile, parsed);
  if (!call) return {};
  const digest = antigravityCallDigest(call.tool_name, call.args);
  bindMatchingDelivery(hookRoot, convParsed.data, call.tool_name, digest, call.request_id);
  options.bindChannel?.(convParsed.data, call.tool_name, digest, call.request_id);
  return {};
}

/**
 * Antigravity Sidecar内から公式CLI `agentapi send-message <conversationId> -- <text>` を1回だけ呼ぶ。
 * 起動前の欠測は outcome_unknown=false、起動後のtimeoutや非0終了は到達を否定できないため outcome_unknown=true とし、自動再送しない。
 */
export async function deliverAntigravityMessage(
  conversationId: string,
  text: string,
  options: AntigravityDeliverOptions = {},
): Promise<void> {
  const conv = conversationIdSchema.parse(conversationId);
  const command = resolveAntigravityAgentApi({ command: options.command, envPath: options.env?.PATH });
  const timeoutMs = options.timeoutMs ?? 30_000;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let started = false;
    let stderr = "";
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    };
    const child = spawn(command, ["send-message", conv, "--", text], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: options.env ?? process.env,
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 既に終了 */ }
      finish(new AntigravityDeliveryError("ANTIGRAVITY_SEND_TIMEOUT", "agentapi send-messageの応答が時間内に返りませんでした。自動再送はしていません", true));
    }, timeoutMs);
    child.on("spawn", () => { started = true; });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", chunk => { if (stderr.length < 2000) stderr += chunk; });
    child.on("error", error => {
      if (!started) {
        finish(new AntigravityDeliveryError("ANTIGRAVITY_AGENTAPI_UNAVAILABLE", `agentapiを起動できません（${error.message}）`, false));
      } else {
        finish(new AntigravityDeliveryError("ANTIGRAVITY_SEND_FAILED", `agentapi実行中に失敗しました（${error.message}）`, true));
      }
    });
    child.on("close", (code, signal) => {
      if (code === 0 && signal === null) {
        finish(null);
        return;
      }
      const detail = stderr.trim() || (signal ? `signal ${signal}` : `exit ${code}`);
      finish(new AntigravityDeliveryError("ANTIGRAVITY_SEND_FAILED", `agentapi send-messageが失敗しました（${detail}）。自動再送はしていません`, true));
    });
  });
}

/**
 * 結合済みかつ回答済みの単発配送を1巡分処理する。
 * 排他claim (`wx`) を取った本文だけを配送し、失敗時は failed.json を残して再送しない。
 */
export async function drainAntigravityDeliveries(
  profile: ProductProfile,
  hookRoot: string = antigravityHookRoot(profile),
  options: { deliver?: AntigravityDeliverFn } = {},
): Promise<number> {
  const deliveriesRoot = path.join(hookRoot, "deliveries");
  if (!fs.existsSync(deliveriesRoot)) return 0;
  const deliver = options.deliver ?? ((conv, text) => deliverAntigravityMessage(conv, text));
  const pending: { deliveryId: string; dir: string; conversationId: string; text: string; created_at: string }[] = [];
  for (const entry of fs.readdirSync(deliveriesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !deliveryIdSchema.safeParse(entry.name).success) continue;
    const dir = path.join(deliveriesRoot, entry.name);
    const bindFile = path.join(dir, "bind.json");
    const answerFile = path.join(dir, "answer.json");
    if (!fs.existsSync(bindFile) || !fs.existsSync(answerFile)) continue;
    if (fs.existsSync(path.join(dir, "claim.json")) || fs.existsSync(path.join(dir, "emitted.json")) || fs.existsSync(path.join(dir, "failed.json"))) continue;
    try {
      const bound = z.object({ conversation_id: conversationIdSchema, created_at: z.string() }).loose().parse(JSON.parse(fs.readFileSync(bindFile, "utf8")));
      const answer = z.object({ delivery_id: deliveryIdSchema, text: z.string() }).parse(JSON.parse(fs.readFileSync(answerFile, "utf8")));
      if (answer.delivery_id !== entry.name) continue;
      pending.push({ deliveryId: entry.name, dir, conversationId: bound.conversation_id, text: answer.text, created_at: bound.created_at });
    } catch { /* 書き込み途中や不正JSONは次巡へ */ }
  }
  pending.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  let processed = 0;
  for (const item of pending) {
    const claimFile = path.join(item.dir, "claim.json");
    try {
      fs.writeFileSync(claimFile, JSON.stringify({ by: "antigravity_sidecar", pid: process.pid, at: new Date().toISOString() }) + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      await withDeliveryEffect(
        profile,
        {
          vendor: "antigravity",
          stage: "emit",
          delivery_ids: [item.deliveryId],
          endpoint: { kind: "antigravity", hook_root: hookRoot, conversation_id: item.conversationId },
          native_context: { conversation_id: item.conversationId },
        },
        () => deliver(item.conversationId, item.text),
      );
      writeJson0600(path.join(item.dir, "emitted.json"), {
        delivery_id: item.deliveryId,
        conversation_id: item.conversationId,
        by: "antigravity_sidecar",
        at: new Date().toISOString(),
      });
      fs.rmSync(claimFile, { force: true });
      processed += 1;
    } catch (error) {
      const deliveryCode = (error as { delivery_code?: unknown } | null)?.delivery_code;
      const outcomeUnknown = (error as { outcome_unknown?: unknown } | null)?.outcome_unknown;
      writeJson0600(path.join(item.dir, "failed.json"), {
        delivery_id: item.deliveryId,
        conversation_id: item.conversationId,
        code: typeof deliveryCode === "string" ? deliveryCode : "ANTIGRAVITY_SEND_FAILED",
        message: error instanceof Error ? error.message : String(error),
        outcome_unknown: outcomeUnknown === false ? false : true,
        at: new Date().toISOString(),
      });
      fs.rmSync(claimFile, { force: true });
    }
  }
  return processed;
}

/**
 * Antigravity Sidecarの常駐ループ。単発配送とchannelの未送信本文を監視し、`agentapi send-message` で届ける。
 */
export async function runAntigravitySidecar(
  profile: ProductProfile,
  options: {
    hookRoot?: string;
    pollMs?: number;
    signal?: AbortSignal;
    deliver?: AntigravityDeliverFn;
    drainChannels?: (deliver: AntigravityDeliverFn) => Promise<number>;
  } = {},
): Promise<void> {
  const hookRoot = options.hookRoot ?? antigravityHookRoot(profile);
  const pollMs = options.pollMs ?? 250;
  const deliver = options.deliver ?? ((conv, text) => deliverAntigravityMessage(conv, text));
  while (!options.signal?.aborted) {
    await drainAntigravityDeliveries(profile, hookRoot, { deliver });
    if (options.drainChannels) await options.drainChannels(deliver);
    if (options.signal?.aborted) break;
    try { await delay(pollMs, undefined, { signal: options.signal }); }
    catch (error) { if ((error as { name?: unknown } | null)?.name === "AbortError") break; throw error; }
  }
}
