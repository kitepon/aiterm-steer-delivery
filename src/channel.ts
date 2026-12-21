// 同じ会話へ何通も送るための受け口（channel）。受信方式はAitermの単発配送と同じ公式の仕組みを使う。
// - Codex: 公式キューはthread単位なので、送るたびに単発配送と同じ submitCodexParentAnswer を呼ぶ。
// - Claude Code: PostToolUse・Stopのasync hook（asyncRewake）が会話ごとに1つだけ待ち、本文をstderrへ出してexit 2で起こす。
//   turnが終わるたびにStopが待機を張り直すので、2通目以降も届く。
// - Cursor: tool結果のchannel IDを公式hookが会話へ結び、次のtool返りにadditional_contextで差し込む。
//   idle中は親が背景で起動した受信processが次の1通を受け取って終わる（親は同じ受信processを張り直す）。
// - その他（Grok等）: 背景の受信processだけで受け取る。
// 本文は受け口がclaimしてから出す。claim後に出力が確定しなければunknownとし、自動では再送しない。
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { writeJson0600 } from "./files.js";
import { hookOwnerProcess, processExists, processIsRunning, readProcessIdentities, readProcessLineage } from "./process.js";
import { antigravityHookRoot, channelRoot, type ProductProfile } from "./profile.js";
import { SteerDeliveryError } from "./errors.js";
import { DeliveryAdmissionError, withDeliveryEffect } from "./delivery-effect.js";
import { liveNodeExecutable } from "./setup-node.js";
import { submitCodexParentAnswer, type CodexParent, type CodexReceiverRuntime } from "./codex-receiver.js";
import type { ClaudeParent } from "./claude-receiver.js";
import { antigravityConversationActive, wakeAntigravityConversation, wakeAntigravityOnce } from "./antigravity-receiver.js";
import { windowsStartProcessArgumentList } from "./windows.js";
import type { WaitProcess } from "./cursor-receive.js";

export type ChannelKind = "codex" | "claude" | "cursor" | "antigravity" | "background";
const uuid = z.uuid();

const channelSchema = z.object({
  schema: z.literal("aiterm-steer.channel.v1"),
  channel_id: z.uuid(),
  kind: z.enum(["codex", "claude", "cursor", "antigravity", "background"]),
  created_at: z.string(),
  codex: z.object({ thread_id: z.uuid(), codex_home: z.string() }).strict().optional(),
  claude: z.object({ session_id: z.uuid(), parent_pid: z.number().int().positive(), parent_started_identity: z.string() }).strict().optional(),
  antigravity: z.object({
    conversation_id: z.uuid().optional(),
    tool_name: z.string().optional(),
    args_digest: z.string().optional(),
  }).strict().optional(),
}).strict();
export type Channel = z.infer<typeof channelSchema>;

export class ChannelError extends SteerDeliveryError {}

let sendSequence = 0;
const itemSchema = z.object({ delivery_id: z.uuid(), text: z.string(), at: z.string() }).strict();
type Item = z.infer<typeof itemSchema>;
export type ChannelDeliveryState = "queued" | "sending" | "emitted" | "unknown" | "withdrawn";

function channelDir(profile: ProductProfile, channelId: string): string {
  return path.join(channelRoot(profile), uuid.parse(channelId));
}
// 1個のprocessだけを読む。全processの一覧は取らない（Windowsでは1回が重く、待機の数だけ回ると端末全体を重くする）。
function processIdentity(pid: number): string | undefined {
  return readProcessIdentities([pid])[0]?.started_identity ?? undefined;
}

function mkdirs(...dirs: string[]): void { for (const dir of dirs) fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }

/**
 * 親の会話にchannelを開く。parentは単発配送と同じ方法で特定したもの（codexParentFromRequest、claudeParentFromRequest、
 * cursorParentFromRequest）。Grok等の特定できない親は null を渡し、背景受信だけのchannelにする。
 */
export function openChannel(
  profile: ProductProfile,
  parent: CodexParent | ClaudeParent | { kind: "cursor" } | { kind: "antigravity"; conversation_id?: string; tool_name?: string; args_digest?: string } | null,
): Channel {
  const channel_id = randomUUID();
  const dir = channelDir(profile, channel_id);
  const created_at = new Date().toISOString();
  let channel: Channel;
  if (parent === null) channel = { schema: "aiterm-steer.channel.v1", channel_id, kind: "background", created_at };
  else if ("thread_id" in parent) channel = { schema: "aiterm-steer.channel.v1", channel_id, kind: "codex", created_at, codex: { thread_id: parent.thread_id, codex_home: parent.codex_home } };
  else if (parent.kind === "cursor") channel = { schema: "aiterm-steer.channel.v1", channel_id, kind: "cursor", created_at };
  else if (parent.kind === "antigravity") {
    const antigravity = {
      ...(parent.conversation_id !== undefined ? { conversation_id: uuid.parse(parent.conversation_id) } : {}),
      ...(parent.tool_name !== undefined ? { tool_name: parent.tool_name } : {}),
      ...(parent.args_digest !== undefined ? { args_digest: parent.args_digest } : {}),
    };
    channel = { schema: "aiterm-steer.channel.v1", channel_id, kind: "antigravity", created_at, antigravity };
  } else {
    // PreToolUse hookが記録した実際の会話と親processに結ぶ。起動時envのsession IDは使わない。
    const request = z.object({ session_id: z.uuid(), parent_pid: z.number().int().positive(), parent_started_identity: z.string() }).loose()
      .parse(JSON.parse(fs.readFileSync(path.join(parent.hook_root, parent.request_id, "request.json"), "utf8")));
    if (request.session_id !== parent.session_id) throw new ChannelError("CHANNEL_PARENT_SESSION_MISMATCH", "The request and the hook conversation do not match");
    channel = { schema: "aiterm-steer.channel.v1", channel_id, kind: "claude", created_at,
      claude: { session_id: request.session_id, parent_pid: request.parent_pid, parent_started_identity: request.parent_started_identity } };
  }
  mkdirs(path.join(dir, "inbox"), path.join(dir, "claims"), path.join(dir, "emitted"));
  writeJson0600(path.join(dir, "channel.json"), channel);
  // channel.json is written before any index entry, so an index entry always points at a readable channel.
  if (channel.claude) {
    const index = path.join(channelRoot(profile), "claude-sessions", channel.claude.session_id);
    mkdirs(index);
    fs.writeFileSync(path.join(index, channel_id), "", { mode: 0o600 });
  }
  if (channel.kind === "antigravity") addIndexEntry(antigravityIndexDir(profile, channel.antigravity?.conversation_id), channel_id);
  sweepChannelRetentionThrottled(profile);
  return channel;
}

export function readChannel(profile: ProductProfile, channelId: string): Channel {
  const file = path.join(channelDir(profile, channelId), "channel.json");
  try { return channelSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ChannelError("CHANNEL_UNKNOWN", "No channel record");
    throw new ChannelError("CHANNEL_STATE_INVALID", "Cannot read the channel record");
  }
}

export function channelClosed(profile: ProductProfile, channelId: string): boolean {
  return fs.existsSync(path.join(channelDir(profile, channelId), "closed.json"));
}

/** channelを閉じる。未取得の本文は残し、待機中の受け口は次の確認で終わる。 */
export function closeChannel(profile: ProductProfile, channelId: string, reason = "closed"): void {
  const dir = channelDir(profile, channelId);
  if (!fs.existsSync(dir)) return;
  // closed.json is the authority; pruning the index entries afterwards is best effort and never fails the close.
  writeJson0600(path.join(dir, "closed.json"), { reason, at: new Date().toISOString() });
  pruneIndexEntries(profile, channelId, dir);
}

const INDEX_MARKER = ".index-v1";
const unboundIndexDir = (profile: ProductProfile) => path.join(channelRoot(profile), "antigravity-unbound");
const antigravityIndexDir = (profile: ProductProfile, conversationId: string | undefined) =>
  conversationId === undefined ? unboundIndexDir(profile) : path.join(channelRoot(profile), "antigravity-conversations", uuid.parse(conversationId));

function addIndexEntry(dir: string, id: string): void {
  mkdirs(dir);
  fs.writeFileSync(path.join(dir, id), "", { mode: 0o600 });
}

/** The conversation a channel is bound to (channel.json, else bind.json), or null. */
function boundConversationOf(dir: string, channel?: Channel): string | null {
  if (channel?.antigravity?.conversation_id) return channel.antigravity.conversation_id;
  try { return String(JSON.parse(fs.readFileSync(path.join(dir, "bind.json"), "utf8")).conversation_id ?? "") || null; } catch { return null; }
}

function pruneIndexEntries(profile: ProductProfile, channelId: string, dir: string): void {
  const root = channelRoot(profile);
  const unlink = (...parts: string[]) => { try { fs.rmSync(path.join(root, ...parts), { force: true }); } catch { /* best effort */ } };
  unlink("antigravity-unbound", channelId);
  let channel: Channel | undefined;
  try { channel = channelSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, "channel.json"), "utf8"))); } catch { /* the id-only entries above are all we can name */ }
  if (channel?.claude) unlink("claude-sessions", channel.claude.session_id, channelId);
  const conv = boundConversationOf(dir, channel);
  if (conv && conversationId(conv)) {
    unlink("antigravity-conversations", conv, channelId);
    unlink("cursor-conversations", conv, channelId);
  }
}

const SWEEP_INTERVAL_MS = 10 * 60_000;
const SETTLED_RETENTION_MS = 24 * 3_600_000;
const UNKNOWN_RETENTION_MS = 7 * 24 * 3_600_000;
const lastSweep = new Map<string, number>();

/**
 * Drops closed channels nobody can still read: empty inbox and every claim withdrawn, after 24 h; a channel that still holds an
 * unknown or sending claim keeps its evidence for 7 days. Open channels are never touched. Best effort, at most once per interval per root.
 */
export function sweepChannelRetentionThrottled(profile: ProductProfile, now = Date.now()): void {
  const root = channelRoot(profile);
  if (now - (lastSweep.get(root) ?? 0) < SWEEP_INTERVAL_MS) return;
  lastSweep.set(root, now);
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !uuid.safeParse(entry.name).success) continue;
      const dir = path.join(root, entry.name);
      try {
        const closedAt = fs.statSync(path.join(dir, "closed.json")).mtimeMs;
        const age = now - closedAt;
        if (age < SETTLED_RETENTION_MS || fs.readdirSync(path.join(dir, "inbox")).some(name => name.endsWith(".json"))) continue;
        const claims = fs.existsSync(path.join(dir, "claims")) ? fs.readdirSync(path.join(dir, "claims")) : [];
        const settled = claims.every(name => {
          try { return JSON.parse(fs.readFileSync(path.join(dir, "claims", name), "utf8")).state === "withdrawn"; } catch { return false; }
        });
        if (!settled && age < UNKNOWN_RETENTION_MS) continue;
        pruneIndexEntries(profile, entry.name, dir);
        fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* not closed, or unreadable: leave it */ }
    }
  } catch { /* the root may not exist yet */ }
}

/**
 * Index entries for channels created before 0.6.1's indexes: once per root, add antigravity entries for every open channel.
 * Idempotent (entries are empty files), so two processes may run it at the same time.
 */
function ensureChannelIndexes(profile: ProductProfile): void {
  const root = channelRoot(profile);
  if (!fs.existsSync(root) || fs.existsSync(path.join(root, INDEX_MARKER))) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !uuid.safeParse(entry.name).success || channelClosed(profile, entry.name)) continue;
    let channel: Channel;
    try { channel = readChannel(profile, entry.name); } catch { continue; }
    if (channel.kind !== "antigravity") continue;
    const conv = boundConversationOf(channelDir(profile, entry.name), channel);
    addIndexEntry(conv ? antigravityIndexDir(profile, conv) : unboundIndexDir(profile), entry.name);
  }
  fs.writeFileSync(path.join(root, INDEX_MARKER), "", { mode: 0o600 });
}

/**
 * 確定した本文を送る。Codexは公式キューへ入れて受付IDを返す（state=submitted）。
 * それ以外はchannelの受信箱へ保存し（state=queued）、受け口が出力した時点でemittedになる。deliveryIdは送る本文ごとに新しいUUID。
 */
export async function sendToChannel(profile: ProductProfile, channelId: string, deliveryId: string, text: string,
  runtime?: CodexReceiverRuntime): Promise<{ state: "submitted" | "queued"; queued_submission_id: string | null }> {
  uuid.parse(deliveryId);
  const channel = readChannel(profile, channelId);
  if (channelClosed(profile, channelId)) throw new ChannelError("CHANNEL_CLOSED", "The channel is closed. The text was not sent");
  if (channel.kind === "codex") {
    const result = await submitCodexParentAnswer(profile, channel.codex!, deliveryId, text, runtime);
    return { state: "submitted", queued_submission_id: result.queued_submission_id };
  }
  const dir = channelDir(profile, channelId);
  // 本文は 受信箱 → claims → emitted の順に移る。同じ向きに見るので、移っている途中の本文も見落とさない。
  if (fs.readdirSync(path.join(dir, "inbox")).some(entry => entry.endsWith(`-${deliveryId}.json`))) {
    throw new ChannelError("CHANNEL_DELIVERY_DUPLICATE", "The text with the same delivery ID is already in the inbox");
  }
  for (const sub of ["claims", "emitted"]) {
    if (fs.existsSync(path.join(dir, sub, `${deliveryId}.json`))) throw new ChannelError("CHANNEL_DELIVERY_DUPLICATE", "The text with the same delivery ID has already been received");
  }
  // 受け口は名前の順に取り出す。同じミリ秒に送った本文も送った順に並ぶよう、processの通し番号を挟む。
  const name = `${Date.now().toString().padStart(15, "0")}-${(sendSequence++).toString().padStart(9, "0")}-${deliveryId}.json`;
  const item: Item = { delivery_id: deliveryId, text, at: new Date().toISOString() };
  // 受け口に途中のファイルを見せない。一時名で書いてから受信箱へ移す。
  const enqueue = () => {
    const temporary = path.join(dir, `.${deliveryId}.${randomUUID()}.tmp`);
    fs.writeFileSync(temporary, JSON.stringify(item) + "\n", { flag: "wx", mode: 0o600 });
    try { fs.linkSync(temporary, path.join(dir, "inbox", name)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ChannelError("CHANNEL_DELIVERY_DUPLICATE", "The text with the same delivery ID is already in the inbox");
      throw error;
    } finally { fs.rmSync(temporary, { force: true }); }
  };
  if (channel.kind === "antigravity") {
    await withDeliveryEffect(profile, { vendor: "antigravity", stage: "queue", delivery_ids: [deliveryId], endpoint: { kind: "antigravity", channel_id: channelId } }, enqueue);
    await wakeIdleAntigravityChannel(profile, channel, deliveryId);
  } else enqueue();
  return { state: "queued", queued_submission_id: null };
}

/** 送った本文の現在の状態。Codexは公式キューの受付までを表す（submitted）。 */
export function channelDeliveryState(profile: ProductProfile, channelId: string, deliveryId: string): ChannelDeliveryState | null {
  uuid.parse(deliveryId);
  const channel = readChannel(profile, channelId);
  if (channel.kind === "codex") return null;
  const dir = channelDir(profile, channelId);
  if (fs.existsSync(path.join(dir, "emitted", `${deliveryId}.json`))) return "emitted";
  const claim = path.join(dir, "claims", `${deliveryId}.json`);
  if (fs.existsSync(claim)) {
    let value: any;
    try { value = JSON.parse(fs.readFileSync(claim, "utf8")); } catch { return "sending"; }
    if (value.state === "unknown") return "unknown";
    if (value.state === "withdrawn") return "withdrawn";
    if (typeof value.pid === "number" && typeof value.started_identity === "string" && !processIsRunning(value.pid, value.started_identity)) return "unknown";
    return "sending";
  }
  return fs.readdirSync(path.join(dir, "inbox")).some(name => name.endsWith(`-${deliveryId}.json`)) ? "queued" : null;
}

/**
 * まだどの受け口も取っていない本文を受信箱から取り下げる。取り下げられたらtrue（親へは出ていない）。
 * 受け口が先に取っていたらfalse。channelを張り直す時に、未取得の本文を新しいchannelへ送り直すために使う。
 */
export function withdrawFromChannel(profile: ProductProfile, channelId: string, deliveryId: string): boolean {
  uuid.parse(deliveryId);
  const dir = channelDir(profile, channelId);
  const inbox = path.join(dir, "inbox");
  const name = fs.existsSync(inbox) ? fs.readdirSync(inbox).find(entry => entry.endsWith(`-${deliveryId}.json`)) : undefined;
  if (!name) return false;
  const claim = path.join(dir, "claims", `${deliveryId}.json`);
  // 受け口のclaimと同じhard linkで取り合う。どちらか一方だけが成功する。
  try { fs.linkSync(path.join(inbox, name), claim); fs.unlinkSync(path.join(inbox, name)); }
  catch (error) { if (["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) return false; throw error; }
  if (alreadyEmitted(dir, deliveryId)) { fs.rmSync(claim, { force: true }); return false; }
  writeJson0600(claim, { delivery_id: deliveryId, state: "withdrawn", at: new Date().toISOString() });
  return true;
}

type Claimed = { channel_id: string; item: Item; claim: string; dir: string; name: string };

/**
 * 受信箱から取った本文と同じ配送IDが、すでに親へ出ているか。出し終えた記録（emitted）はclaimを消す前に書くので、
 * claimを取れた後に見れば確実に分かる。同じ配送IDが受信箱に二重に入っていた時（0.4.3までの送信）に、二度目を親へ出さないため。
 */
function alreadyEmitted(dir: string, deliveryId: string): boolean {
  return fs.existsSync(path.join(dir, "emitted", `${deliveryId}.json`));
}

/** 受信箱の本文を到着順にclaimする。hard linkの作成で、同じ本文を二つの受け口が取らないようにする。 */
function claimPending(profile: ProductProfile, channelId: string, by: string, limit = Infinity): Claimed[] {
  const dir = channelDir(profile, channelId);
  const inbox = path.join(dir, "inbox");
  if (!fs.existsSync(inbox)) return [];
  let identity: string | undefined;
  const claimed: Claimed[] = [];
  for (const name of fs.readdirSync(inbox).filter(entry => entry.endsWith(".json")).sort()) {
    if (claimed.length >= limit) break;
    const source = path.join(inbox, name);
    let item: Item;
    try { item = itemSchema.parse(JSON.parse(fs.readFileSync(source, "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const claim = path.join(dir, "claims", `${item.delivery_id}.json`);
    try { fs.linkSync(source, claim); fs.unlinkSync(source); }
    catch (error) { if (["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) continue; throw error; }
    if (alreadyEmitted(dir, item.delivery_id)) { fs.rmSync(claim, { force: true }); continue; }
    identity ??= processIdentity(process.pid) ?? "unknown";
    writeJson0600(claim, { ...item, state: "sending", by, pid: process.pid, started_identity: identity });
    claimed.push({ channel_id: channelId, item, claim, dir, name });
  }
  return claimed;
}

function settle(entries: Claimed[], by: string, state: "emitted" | "unknown"): void {
  for (const entry of entries) {
    if (state === "emitted") {
      writeJson0600(path.join(entry.dir, "emitted", `${entry.item.delivery_id}.json`), { delivery_id: entry.item.delivery_id, by, at: new Date().toISOString() });
      fs.rmSync(entry.claim, { force: true });
    } else {
      writeJson0600(entry.claim, { ...entry.item, state: "unknown", by });
    }
  }
}

/** Puts claimed text back in the inbox under its original name so channelDeliveryState reads "queued" again. */
function restoreClaimed(entries: Claimed[]): void {
  for (const entry of entries) {
    writeJson0600(path.join(entry.dir, "inbox", entry.name), entry.item);
    fs.rmSync(entry.claim, { force: true });
  }
}

/** claimした本文を出力し、出力が確定したものだけをemittedにする。出力の途中で失敗したらunknownにする。 */
async function emitClaimed(entries: Claimed[], by: string, emit: (texts: string[]) => Promise<void> | void): Promise<void> {
  try { await emit(entries.map(entry => entry.item.text)); }
  catch (error) { settle(entries, by, "unknown"); throw error; }
  settle(entries, by, "emitted");
}

// ---- Claude Code ----

function sessionIndex(profile: ProductProfile, sessionId: string): string {
  return path.join(channelRoot(profile), "claude-sessions", uuid.parse(sessionId));
}

/** channel.json never changes after it is written, so a caller that polls passes a cache and reads each file once. */
function openClaudeChannels(profile: ProductProfile, sessionId: string, cache = new Map<string, Channel>()): Channel[] {
  const index = sessionIndex(profile, sessionId);
  if (!fs.existsSync(index)) return [];
  const names = fs.readdirSync(index).filter(name => uuid.safeParse(name).success);
  for (const id of cache.keys()) if (!names.includes(id)) cache.delete(id);
  return names.flatMap(name => {
    if (channelClosed(profile, name)) { cache.delete(name); return []; }
    try {
      const channel = cache.get(name) ?? readChannel(profile, name);
      cache.set(name, channel);
      return channel.claude?.session_id === sessionId ? [channel] : [];
    } catch (error) {
      if (error instanceof ChannelError && error.delivery_code === "CHANNEL_UNKNOWN") return [];
      throw error;
    }
  });
}

/** 会話ごとに待機processを1つにする。生きている待機があればfalse。終了した待機の記録は引き継ぐ。 */
function acquireWaiter(index: string): string | null {
  const file = path.join(index, "waiter.json");
  const identity = processIdentity(process.pid);
  if (!identity) throw new ChannelError("CHANNEL_WAITER_UNAVAILABLE", "Cannot confirm the receiving hook process");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, started_identity: identity }) + "\n", { flag: "wx", mode: 0o600 });
      return identity;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let owner: { pid?: unknown; started_identity?: unknown } = {};
    try { owner = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* 書き込み途中。次の試行で読む */ }
    if (typeof owner.pid === "number" && typeof owner.started_identity === "string" && processIsRunning(owner.pid, owner.started_identity)) return null;
    // 終了した待機の記録。renameで一つのprocessだけが片付ける。
    try { fs.renameSync(file, path.join(index, `waiter.${randomUUID()}.stale`)); } catch { /* 他のprocessが先に片付けた */ }
    for (const name of fs.readdirSync(index).filter(entry => entry.endsWith(".stale"))) fs.rmSync(path.join(index, name), { force: true });
  }
  return null;
}

function releaseWaiter(index: string, identity: string): void {
  const file = path.join(index, "waiter.json");
  try {
    const owner = JSON.parse(fs.readFileSync(file, "utf8"));
    if (owner.pid === process.pid && owner.started_identity === identity) fs.rmSync(file, { force: true });
  } catch { /* 既に無い */ }
}

/** このhookを起こしたClaude Codeのprocess。shellを通す形のhookでは、直接の親のshellの先をたどる。分からなければnull。 */
function currentHookOwner(): { pid: number; started_identity: string } | null {
  const owner = hookOwnerProcess(readProcessLineage(process.ppid), process.ppid);
  return owner ? { pid: owner.pid, started_identity: owner.started_identity } : null;
}

/**
 * Claude Codeのhook（PostToolUse・Stop、asyncRewake）から呼ぶ。その会話のchannelに届いた本文を待ち、
 * 出力したら2（親を起こす）、待つものが無い・他の待機が生きている・会話が終わったなら0を返す。
 *
 * 待機は、このhookを起こしたClaude Codeのprocessが生きている間だけ続ける。本文はそのprocessへ出すので、居なくなった後に取ると失う。
 * channelを開いた時のprocess（`channel.claude.parent_pid`）が居なくなっていても、同じ会話（session_id）のhookを走らせている今のprocessへ出す。
 * Claude Codeが起動し直して同じ会話を再開した後も、前のprocessが開いたchannelの本文が届く。
 * hookを起こしたprocessを確かめられない時だけ、channelを開いた時のprocessの生き死にで決める。
 */
// 待機は最長で1日続き、会話の数だけ同時に動く。5秒おきの確かめはpidの有無だけにして（processを起こさない）、
// 開始時刻は最初とこの間隔でだけ照合する。出す先が終わった直後に同じpidが使い回された時だけ、待機の終わりが最長でこの間隔だけ遅れる。
const WAITER_OWNER_IDENTITY_RECHECK_MS = 60_000;

/** claude -p とAgent SDK（Aiterm/BellTeamの席を含む）は、asyncRewakeのhookが戻るまで番（と中断）を止める。待たず、今ある本文だけ出す。 */
function nonInteractiveClaude(env: NodeJS.ProcessEnv): boolean {
  return ["sdk-cli", "sdk-ts", "sdk-py"].includes(env.CLAUDE_CODE_ENTRYPOINT ?? "");
}

export async function runClaudeChannelWaiter(profile: ProductProfile, input: unknown, emit: (text: string) => Promise<void> | void,
  options: { wait_ms?: number; poll_ms?: number; owner?: { pid: number; started_identity: string } | null;
    // 試験用。出す先の確かめ方、pidの有無を見る間隔、開始時刻を照合し直す間隔。
    owner_check_ms?: number; identity_recheck_ms?: number; env?: NodeJS.ProcessEnv;
    runtime?: { exists: (pid: number) => boolean; identity: (pid: number) => string | undefined } } = {}): Promise<0 | 2> {
  const event = z.object({ session_id: z.uuid() }).loose().parse(input);
  const cache = new Map<string, Channel>();
  if (!openClaudeChannels(profile, event.session_id, cache).length) return 0;
  if (nonInteractiveClaude(options.env ?? process.env)) {
    // 待たずに1回だけ取る。無ければ0。本文は次のPostToolUse/Stop/SessionStartのhookで届く。
    const claimed = openClaudeChannels(profile, event.session_id).flatMap(channel => claimPending(profile, channel.channel_id, "claude_hook"))
      .sort((left, right) => left.item.at < right.item.at ? -1 : left.item.at > right.item.at ? 1 : 0);
    if (!claimed.length) return 0;
    await emitClaimed(claimed, "claude_hook", texts => emit(texts.join("\n\n")));
    return 2;
  }
  const owner = options.owner === undefined ? currentHookOwner() : options.owner;
  const index = sessionIndex(profile, event.session_id);
  const identity = acquireWaiter(index);
  if (!identity) return 0;
  const deadline = Date.now() + (options.wait_ms ?? 86_340_000);
  const runtime = options.runtime ?? { exists: processExists, identity: processIdentity };
  const recheckMs = options.identity_recheck_ms ?? WAITER_OWNER_IDENTITY_RECHECK_MS;
  let lastParentCheck = 0;
  let lastIdentityCheck: number | null = null;
  try {
    for (;;) {
      const channels = openClaudeChannels(profile, event.session_id, cache);
      if (!channels.length) return 0;
      if (Date.now() - lastParentCheck >= (options.owner_check_ms ?? 5_000)) {
        lastParentCheck = Date.now();
        // 本文を出す先（このhookを起こしたClaude process）が終わっていたら、本文を取らずに待機を終える。
        const verify = lastIdentityCheck === null || lastParentCheck - lastIdentityCheck >= recheckMs;
        if (verify) lastIdentityCheck = lastParentCheck;
        const running = (pid: number, identity: string) => runtime.exists(pid) && (!verify || runtime.identity(pid) === identity);
        const alive = owner ? running(owner.pid, owner.started_identity)
          : channels.some(channel => running(channel.claude!.parent_pid, channel.claude!.parent_started_identity));
        if (!alive) return 0;
      }
      // 同じ会話に開いているchannelが幾つかある時（起動し直す前のchannelと後のchannel）も、届いた順に出す。
      const claimed = channels.flatMap(channel => claimPending(profile, channel.channel_id, "claude_hook"))
        .sort((left, right) => left.item.at < right.item.at ? -1 : left.item.at > right.item.at ? 1 : 0);
      if (claimed.length) {
        await emitClaimed(claimed, "claude_hook", texts => emit(texts.join("\n\n")));
        return 2;
      }
      if (Date.now() >= deadline) {
        const notice = profile.channels?.claude_expiry_notice;
        if (!notice) return 0;
        await emit(notice);
        return 2;
      }
      await delay(options.poll_ms ?? 250);
    }
  } finally {
    releaseWaiter(index, identity);
  }
}

/** Claude CodeのSessionEndで、その会話のchannelを閉じる。未取得の本文は残る。 */
export function closeClaudeSessionChannels(profile: ProductProfile, input: unknown): void {
  const { session_id } = z.object({ session_id: z.uuid() }).loose().parse(input);
  for (const channel of openClaudeChannels(profile, session_id)) closeChannel(profile, channel.channel_id, "session_end");
}

// ---- Cursor ----

const CHANNEL_LINE = /^steer_channel=([0-9a-f-]{36})$/i;

/** tool結果（structuredContentのsteer_channel.channel_id、または本文の`steer_channel=<uuid>`行）からchannel IDを読む。 */
export function channelIdFromResult(value: unknown, depth = 0): string | null {
  if (depth > 3 || value === null || value === undefined) return null;
  let parsed: unknown = value;
  if (typeof value === "string") { try { parsed = JSON.parse(value); } catch { parsed = null; } }
  if (parsed !== null && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    const structured = record.structuredContent;
    const carrier = structured !== null && typeof structured === "object" ? structured as Record<string, unknown> : record;
    const marker = carrier.steer_channel;
    if (marker !== null && typeof marker === "object") {
      const id = (marker as { channel_id?: unknown }).channel_id;
      if (typeof id === "string" && uuid.safeParse(id).success) return id;
    }
    if (depth === 0 && Array.isArray(record.content)) {
      for (const entry of record.content) {
        const text = entry !== null && typeof entry === "object" ? (entry as { text?: unknown }).text : undefined;
        if (typeof text === "string") {
          const id = channelIdFromResult(text, depth + 1);
          if (id) return id;
        }
      }
    }
  }
  if (typeof value === "string") {
    for (const line of value.split("\n")) {
      const match = CHANNEL_LINE.exec(line.trim());
      if (match && uuid.safeParse(match[1]).success) return match[1];
    }
  }
  return null;
}

/** tool結果へ載せる印。CursorのhookはこれでchannelをCursorの実際の会話へ結ぶ。 */
export function channelMarker(channel: Channel): { structured: { steer_channel: { channel_id: string } }; text: string } {
  return { structured: { steer_channel: { channel_id: channel.channel_id } }, text: `steer_channel=${channel.channel_id}` };
}

function conversationId(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return null;
  if (value.includes("/") || value.includes("\\") || value.includes("..")) return null;
  return value;
}

/**
 * Cursorの公式hook（afterMCPExecution・postToolUse・postToolUseFailure）から呼ぶ。
 * dispatch toolの結果にあるchannelをその会話へ結び、tool返りのhookでは結ばれたchannelの本文を差し込み用に返す。
 */
export async function handleCursorChannelHook(profile: ProductProfile, event: Record<string, unknown>,
  emit: (text: string) => Promise<void> | void): Promise<boolean> {
  const name = event.hook_event_name;
  if (name !== "afterMCPExecution" && name !== "postToolUse" && name !== "postToolUseFailure") return false;
  const conv = conversationId(event.conversation_id);
  if (!conv) return false;
  const payload = name === "afterMCPExecution" ? event.result_json : event.tool_output;
  const bound = channelIdFromResult(payload);
  const conversations = path.join(channelRoot(profile), "cursor-conversations");
  if (bound && fs.existsSync(channelDir(profile, bound))) {
    const channel = readChannel(profile, bound);
    if (channel.kind === "cursor") {
      const bindFile = path.join(channelDir(profile, bound), "bind.json");
      if (!fs.existsSync(bindFile)) writeJson0600(bindFile, { conversation_id: conv, at: new Date().toISOString() });
      const bindConv = JSON.parse(fs.readFileSync(bindFile, "utf8")).conversation_id;
      if (bindConv === conv) {
        mkdirs(path.join(conversations, conv));
        fs.writeFileSync(path.join(conversations, conv, bound), "", { mode: 0o600 });
      }
    }
  }
  if (name === "afterMCPExecution") return false;
  const index = path.join(conversations, conv);
  if (!fs.existsSync(index)) return false;
  const claimed = fs.readdirSync(index).filter(id => uuid.safeParse(id).success && !channelClosed(profile, id))
    .flatMap(id => claimPending(profile, id, "cursor_hook"));
  if (!claimed.length) return false;
  await emitClaimed(claimed, "cursor_hook", texts => emit(texts.join("\n\n")));
  return true;
}

// ---- 背景受信（Cursorのidle時、Grok等） ----

/** 親の背景process APIへそのまま渡す起動情報。scriptは製品のchannel受信入口の絶対path。 */
export function channelReceiveProcess(script: string, channelId: string, executable = liveNodeExecutable()): WaitProcess {
  const args = [script, "--channel", uuid.parse(channelId)];
  return { executable, args, windows_start_process_argument_list: process.platform === "win32" ? windowsStartProcessArgumentList(args) : null };
}

export type ChannelReceiveResult =
  | { outcome: "delivered"; channel_id: string; deliveries: { delivery_id: string; text: string }[] }
  | { outcome: "timeout" | "closed" | "reader_gone"; channel_id: string };

function inboxHasText(profile: ProductProfile, channelId: string): boolean {
  try { return fs.readdirSync(path.join(channelDir(profile, channelId), "inbox")).some(entry => entry.endsWith(".json")); } catch { return false; }
}

/**
 * 次に届いた本文を受け取って終わる。受け取った本文はこの時点でemittedになる（出力は呼び出し側が行う）。
 * hookが先に差し込んだ本文は飛ばして、その次を待つ。
 * readerを渡すと、読み手が居なくなった時に待ちを直ちに終え、本文を取る前に読み手へ書けるか確かめる。居なければ本文を取らず
 * （queuedのまま残る）、reader_goneで終わる。空の待ちの間は読み手へ書かない。
 */
export async function receiveFromChannel(profile: ProductProfile, channelId: string,
  options: { wait_ms?: number; poll_ms?: number; emit?: (result: ChannelReceiveResult) => Promise<void> | void;
    reader?: { readonly gone: Promise<void>; probe(): Promise<boolean> } } = {}): Promise<ChannelReceiveResult> {
  // The background receiver prints the text itself; there is no native input port to admit it through.
  if (profile.delivery_admission) throw new DeliveryAdmissionError("DELIVERY_ADMISSION_UNSUPPORTED", "The channel input execution port is not connected");
  readChannel(profile, channelId);
  const deadline = Date.now() + (options.wait_ms ?? 86_400_000);
  const emit = options.emit ?? (() => undefined);
  const reader = options.reader;
  const waiting = new AbortController();
  let gone = false;
  void reader?.gone.then(() => { gone = true; waiting.abort(); });
  const readerGone = (): ChannelReceiveResult => ({ outcome: "reader_gone", channel_id: channelId });
  try {
    for (;;) {
      if (gone) return readerGone();
      const closed = channelClosed(profile, channelId);
      // Only when there is something to hand over: a closed channel or queued text. Nothing is claimed before the reader is confirmed.
      if (reader && (closed || inboxHasText(profile, channelId)) && !(await reader.probe())) return readerGone();
      if (closed) {
        const result: ChannelReceiveResult = { outcome: "closed", channel_id: channelId };
        await emit(result);
        return result;
      }
      const claimed = claimPending(profile, channelId, "receiver");
      if (claimed.length) {
        const result: ChannelReceiveResult = { outcome: "delivered", channel_id: channelId,
          deliveries: claimed.map(entry => ({ delivery_id: entry.item.delivery_id, text: entry.item.text })) };
        await emitClaimed(claimed, "receiver", () => emit(result));
        return result;
      }
      if (Date.now() >= deadline) {
        const result: ChannelReceiveResult = { outcome: "timeout", channel_id: channelId };
        await emit(result);
        return result;
      }
      await delay(options.poll_ms ?? 250, undefined, { signal: waiting.signal }).catch(() => undefined);
    }
  } finally { waiting.abort(); }
}

// ---- Antigravity ----

/** AntigravityのPostToolUse hookから呼ぶ。未結合のantigravity channelをtool_name・args_digestでconversationIdへ結ぶ。 */
export function bindAntigravityChannel(
  profile: ProductProfile,
  conversationId: string,
  toolName: string,
  argsDigest: string,
  requestId: string | null = null,
): string | null {
  const conv = uuid.parse(conversationId);
  if (!fs.existsSync(channelRoot(profile))) return null;
  ensureChannelIndexes(profile);
  const unbound = unboundIndexDir(profile);
  const dropUnbound = (id: string) => { try { fs.rmSync(path.join(unbound, id), { force: true }); } catch { /* best effort */ } };
  const candidates: { channel_id: string; dir: string; created_at: string }[] = [];
  for (const name of fs.existsSync(unbound) ? fs.readdirSync(unbound) : []) {
    if (!uuid.safeParse(name).success) continue;
    const dir = channelDir(profile, name);
    let channel: Channel;
    try { channel = readChannel(profile, name); } catch { dropUnbound(name); continue; }
    if (channelClosed(profile, name) || channel.kind !== "antigravity" || channel.antigravity?.conversation_id) { dropUnbound(name); continue; }
    const bound = boundConversationOf(dir, channel);
    if (bound) {
      // A crash between bind.json and the conversation index left this entry: finish the move.
      addIndexEntry(antigravityIndexDir(profile, bound), name);
      dropUnbound(name);
      continue;
    }
    if (channel.antigravity?.tool_name === toolName && channel.antigravity?.args_digest === argsDigest) {
      candidates.push({ channel_id: name, dir, created_at: channel.created_at });
    }
  }
  candidates.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  for (const candidate of candidates) {
    try {
      fs.writeFileSync(
        path.join(candidate.dir, "bind.json"),
        JSON.stringify({ conversation_id: conv, request_id: requestId, at: new Date().toISOString() }, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      // bind.json is the authority; the conversation entry goes in before the unbound entry leaves.
      addIndexEntry(antigravityIndexDir(profile, conv), candidate.channel_id);
      dropUnbound(candidate.channel_id);
      return candidate.channel_id;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") { dropUnbound(candidate.channel_id); continue; }
      throw error;
    }
  }
  return null;
}

function antigravityChannelConversationId(profile: ProductProfile, channel: Channel): string | null {
  if (channel.antigravity?.conversation_id) return channel.antigravity.conversation_id;
  const bindFile = path.join(channelDir(profile, channel.channel_id), "bind.json");
  if (!fs.existsSync(bindFile)) return null;
  try {
    return uuid.parse(JSON.parse(fs.readFileSync(bindFile, "utf8")).conversation_id);
  } catch {
    return null;
  }
}

/**
 * AntigravityのPreInvocation・Stop hookから呼ぶ。この会話に結んだ開いているchannelの未取得本文をclaimし、emittedにして返す。
 * 本文はhookの出力で会話へ渡るので、出力の書き込み失敗までは見えない（出力前に確定する）。
 */
export async function takeAntigravityChannelTexts(profile: ProductProfile, conversationId: string): Promise<string[]> {
  if (!fs.existsSync(channelRoot(profile))) return [];
  ensureChannelIndexes(profile);
  const index = antigravityIndexDir(profile, conversationId);
  const claimed: Claimed[] = [];
  for (const name of fs.existsSync(index) ? fs.readdirSync(index) : []) {
    if (!uuid.safeParse(name).success || channelClosed(profile, name)) continue;
    let channel: Channel;
    try { channel = readChannel(profile, name); } catch { continue; }
    if (channel.kind !== "antigravity" || antigravityChannelConversationId(profile, channel) !== conversationId) continue;
    claimed.push(...claimPending(profile, channel.channel_id, "antigravity_hook"));
  }
  sweepChannelRetentionThrottled(profile);
  if (!claimed.length) return [];
  // Arrival order across every open channel of the conversation, then one admission for the whole batch.
  claimed.sort((left, right) => left.item.at < right.item.at ? -1 : left.item.at > right.item.at ? 1 : 0);
  try {
    await withDeliveryEffect(profile, { vendor: "antigravity", stage: "emit", delivery_ids: claimed.map(entry => entry.item.delivery_id),
      endpoint: { kind: "antigravity", conversation_id: conversationId }, native_context: { conversation_id: conversationId } }, () => undefined);
  } catch (error) {
    // Refused before anything was issued: the text is still queued, so put it back for the next hook.
    if ((error as { outcome_unknown?: unknown } | null)?.outcome_unknown === false) restoreClaimed(claimed);
    else settle(claimed, "antigravity_hook", "unknown");
    throw error;
  }
  settle(claimed, "antigravity_hook", "emitted");
  return claimed.map(entry => entry.item.text);
}

/**
 * 本文を受信箱に置いた後、結合済みで眠っている（turnの途中でない）antigravity channelの会話を一度起こす。
 * 起こせなくても本文は受信箱に残り、次のPreInvocationで届く。そのため失敗は送信の失敗にしない。
 */
async function wakeIdleAntigravityChannel(profile: ProductProfile, channel: Channel, deliveryId: string): Promise<void> {
  const conv = antigravityChannelConversationId(profile, channel);
  if (!conv || antigravityConversationActive(antigravityHookRoot(profile), conv)) return;
  try {
    // A refused wake never starts agy; the admitted queued text stays in the inbox for the next PreInvocation.
    await wakeAntigravityOnce(antigravityHookRoot(profile), conv, id => wakeAntigravityConversation(id),
      action => withDeliveryEffect(profile, { vendor: "antigravity", stage: "wake", delivery_ids: [deliveryId],
        endpoint: { kind: "antigravity", channel_id: channel.channel_id }, native_context: { conversation_id: conv } }, action));
  } catch { /* 本文は受信箱に残る */ }
}
