// Cursor親の受信口。会話への差し込みはCursor公式hookのadditional_context、idle時の起床は受け口processが担う。
// MCP要求に会話IDは届かないので、tool結果に載せた配送IDを公式hookが読み、実際のconversation_idへ結ぶ。
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { waitForFileState, withoutBom, writeJson0600 } from "./files.js";
import { withDeliveryEffect, DeliveryAdmissionError } from "./delivery-effect.js";
import { CursorDeliveryError } from "./errors.js";
import type { ProductProfile } from "./profile.js";
import { commandNamesFile } from "./hook-setup.js";

export const cursorParentSchema = z.object({
  kind: z.literal("cursor"),
  hook_root: z.string(),
}).strict();
export type CursorParent = z.infer<typeof cursorParentSchema>;

const deliveryIdSchema = z.string().uuid();

// Cursor DesktopはMCPのinitializeで "cursor-vscode"、Cursor CLI（cursor-agent）は "Cursor" と名乗る。
// どちらも同じ ~/.cursor/hooks.json のhookで届く。
export function isCursorMcpClient(clientName: string | undefined): boolean {
  if (clientName === undefined) return false;
  return clientName === "cursor-vscode" || clientName.startsWith("cursor-vscode ") || clientName === "Cursor";
}

export function cursorHooksFile(home = process.env.HOME ?? homedir()): string {
  return path.join(process.env.CURSOR_HOME ?? path.join(home, ".cursor"), "hooks.json");
}

export function cursorParentHooksRegistered(profile: ProductProfile, document: unknown): boolean {
  if (document === null || typeof document !== "object" || Array.isArray(document)) return false;
  const hooks = (document as { hooks?: unknown }).hooks;
  if (hooks === null || typeof hooks !== "object" || Array.isArray(hooks)) return false;
  const owns = (event: string) => {
    const list = (hooks as Record<string, unknown>)[event];
    return Array.isArray(list) && list.some(entry => {
      if (entry === null || typeof entry !== "object") return false;
      const command = (entry as { command?: unknown }).command;
      return typeof command === "string" && commandNamesFile(command, profile.hooks.cursor);
    });
  };
  return owns("postToolUse") && owns("afterMCPExecution");
}

export function verifyCursorParent(profile: ProductProfile, parent: CursorParent, hooksFile = cursorHooksFile()): void {
  cursorParentSchema.parse(parent);
  let document: unknown;
  try { document = JSON.parse(fs.readFileSync(hooksFile, "utf8")); }
  catch { throw new CursorDeliveryError("CURSOR_PARENT_HOOK_UNAVAILABLE", `The Cursor hook is not registered. Run ${profile.setup_command}`); }
  if (!cursorParentHooksRegistered(profile, document)) {
    throw new CursorDeliveryError("CURSOR_PARENT_HOOK_UNAVAILABLE", `The Cursor hook is not registered. Run ${profile.setup_command}`);
  }
}

export function cursorParentFromRequest(
  profile: ProductProfile,
  clientName: string | undefined,
  options: { hookRoot: string; hooksFile?: string },
): CursorParent | null {
  if (!isCursorMcpClient(clientName)) return null;
  const parent: CursorParent = { kind: "cursor", hook_root: options.hookRoot };
  verifyCursorParent(profile, parent, options.hooksFile);
  return parent;
}

function deliveryDir(parent: CursorParent, deliveryId: string): string {
  return path.join(parent.hook_root, "deliveries", deliveryIdSchema.parse(deliveryId));
}

export function prepareCursorDelivery(parent: CursorParent, deliveryId: string): void {
  cursorParentSchema.parse(parent);
  fs.mkdirSync(deliveryDir(parent, deliveryId), { recursive: true, mode: 0o700 });
}

export async function submitCursorParentAnswer(
  parent: CursorParent,
  deliveryId: string,
  text: string,
  timeoutMs = 86_400_000,
  profile?: ProductProfile,
): Promise<{ queued_submission_id: null }> {
  parent = cursorParentSchema.parse(parent);
  const dir = deliveryDir(parent, deliveryId);
  const write = () => writeJson0600(path.join(dir, "answer.json"), { delivery_id: deliveryId, text });
  if (profile) await withDeliveryEffect(profile, { vendor: "cursor", stage: "queue", delivery_ids: [deliveryId], endpoint: parent }, write);
  else write();
  try {
    await waitForFileState(dir, () => fs.existsSync(path.join(dir, "claim.json")) ? true : undefined, timeoutMs);
  } catch (error) {
    if (error instanceof Error && error.message === "WAIT_FOR_FILE_TIMEOUT") {
      throw new CursorDeliveryError("CURSOR_PARENT_DELIVERY_UNCLAIMED", "The Cursor parent did not take the answer in time. The answer is kept stored");
    }
    throw error;
  }
  return { queued_submission_id: null };
}

function conversationId(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return null;
  if (value.includes("/") || value.includes("\\") || value.includes("..")) return null;
  return value;
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value); }
  catch { return null; }
}

function deliveryIdFromResult(value: unknown, depth = 0): string | null {
  if (depth > 3 || value === null || value === undefined) return null;
  const parsed = typeof value === "string" ? parseJson(value) : value;
  if (parsed === null || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const structured = record.structuredContent;
  const carrier = structured !== null && typeof structured === "object" ? structured as Record<string, unknown> : record;
  const parentDelivery = carrier.parent_delivery;
  if (parentDelivery !== null && typeof parentDelivery === "object") {
    const id = (parentDelivery as { delivery_id?: unknown }).delivery_id;
    if (typeof id === "string" && deliveryIdSchema.safeParse(id).success) return id;
  }
  if (depth === 0 && Array.isArray(record.content)) {
    for (const entry of record.content) {
      if (entry !== null && typeof entry === "object" && (entry as { type?: unknown }).type === "text") {
        const text = (entry as { text?: unknown }).text;
        if (typeof text === "string") {
          const id = deliveryIdFromResult(text, depth + 1) ?? deliveryIdInText(text);
          if (id) return id;
        }
      }
    }
  }
  return null;
}

function deliveryIdInText(text: string): string | null {
  for (const line of text.split("\n")) {
    const match = /^delivery_id=([0-9a-f-]{36})$/i.exec(line.trim());
    if (match && deliveryIdSchema.safeParse(match[1]).success) return match[1];
  }
  return null;
}

function toolBaseName(profile: ProductProfile, name: string): string {
  const tail = name.split(/[:.]/).pop() ?? name;
  const prefix = `mcp__${profile.mcp_server}__`;
  return tail.startsWith(prefix) ? tail.slice(prefix.length) : tail;
}

function claim(dir: string, channel: "hook" | "receiver"): boolean {
  try {
    fs.writeFileSync(path.join(dir, "claim.json"), JSON.stringify({ channel, at: new Date().toISOString() }), { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function bind(hookRoot: string, deliveryId: string, conv: string): void {
  const dir = path.join(hookRoot, "deliveries", deliveryId);
  if (!fs.existsSync(dir)) return;
  const bindFile = path.join(dir, "bind.json");
  if (!fs.existsSync(bindFile)) {
    writeJson0600(bindFile, { conversation_id: conv, created_at: new Date().toISOString() });
  }
  const indexDir = path.join(hookRoot, "conversations", conv);
  fs.mkdirSync(indexDir, { recursive: true, mode: 0o700 });
  const index = path.join(indexDir, deliveryId);
  if (!fs.existsSync(index)) fs.writeFileSync(index, "", { mode: 0o600 });
}

function inject(hookRoot: string, conv: string): { delivery_id: string; text: string }[] {
  const indexDir = path.join(hookRoot, "conversations", conv);
  if (!fs.existsSync(indexDir)) return [];
  const pending = fs.readdirSync(indexDir).flatMap(deliveryId => {
    const dir = path.join(hookRoot, "deliveries", deliveryId);
    const answerFile = path.join(dir, "answer.json");
    const bindFile = path.join(dir, "bind.json");
    if (!fs.existsSync(answerFile) || !fs.existsSync(bindFile)) return [];
    const answer = z.object({ delivery_id: z.string(), text: z.string() }).parse(JSON.parse(fs.readFileSync(answerFile, "utf8")));
    const bound = z.object({ conversation_id: z.string(), created_at: z.string() }).parse(JSON.parse(fs.readFileSync(bindFile, "utf8")));
    if (answer.delivery_id !== deliveryId || bound.conversation_id !== conv) return [];
    return [{ deliveryId, dir, created_at: bound.created_at, text: answer.text }];
  }).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const texts: { delivery_id: string; text: string }[] = [];
  for (const item of pending) {
    const index = path.join(indexDir, item.deliveryId);
    if (!claim(item.dir, "hook")) {
      if (fs.existsSync(path.join(item.dir, "claim.json"))) fs.rmSync(index, { force: true });
      continue;
    }
    texts.push({ delivery_id: item.deliveryId, text: item.text });
    fs.rmSync(index, { force: true });
  }
  return texts;
}

/** Malformed hook input is a coded error (outcome_unknown=false); nothing was delivered. */
export function parseCursorHookInput(raw: string): { event: Record<string, unknown>; name: string; conv: string } {
  const invalid = (reason: string) => new CursorDeliveryError("CURSOR_HOOK_INPUT_INVALID", reason, false);
  let parsed: unknown;
  try { parsed = JSON.parse(withoutBom(raw)); } catch { throw invalid("The hook input is not valid JSON"); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid("The hook input must be a JSON object");
  const event = parsed as Record<string, unknown>;
  const name = event.hook_event_name;
  if (name !== "afterMCPExecution" && name !== "postToolUse" && name !== "postToolUseFailure") throw invalid("The hook input has an unsupported hook_event_name");
  const conv = conversationId(event.conversation_id);
  if (!conv) throw invalid("The hook input has no valid conversation_id");
  return { event, name, conv };
}

export async function handleCursorHook(profile: ProductProfile, raw: string, hookRoot: string,
  nativeEmit?: (output: Record<string, unknown>) => Promise<void>): Promise<Record<string, unknown>> {
  const { event, name, conv } = parseCursorHookInput(raw);
  const toolName = typeof event.tool_name === "string" ? event.tool_name : "";
  if (profile.dispatch_tools.includes(toolBaseName(profile, toolName))) {
    const payload = name === "afterMCPExecution" ? event.result_json : event.tool_output;
    const deliveryId = deliveryIdFromResult(payload);
    if (deliveryId) bind(hookRoot, deliveryId, conv);
  }
  if (name === "postToolUse" || name === "postToolUseFailure") {
    // This legacy return-value API has no actual stdout effect boundary.
    // Required admission must not release a lease before a caller emits it.
    if (profile.delivery_admission && !nativeEmit) throw new DeliveryAdmissionError("DELIVERY_ADMISSION_UNSUPPORTED", "The Cursor hook output port is not connected");
    const texts = inject(hookRoot, conv);
    if (texts.length > 0) {
      const result = { additional_context: texts.map(item => item.text).join("\n\n") };
      if (!profile.delivery_admission) return result;
      try {
        await withDeliveryEffect(profile, { vendor: "cursor", stage: "emit", delivery_ids: texts.map(item => item.delivery_id),
          endpoint: { kind: "cursor", hook_root: hookRoot }, native_context: { conversation_id: conv, hook_event_name: name } },
        () => nativeEmit!(result));
        return {}; // stdout was emitted inside the lease, never emit it twice
      } catch (error) {
        for (const item of texts) writeJson0600(path.join(hookRoot, "deliveries", item.delivery_id, "failed.json"), {
          delivery_id: item.delivery_id, outcome_unknown: (error as { outcome_unknown?: unknown }).outcome_unknown === true,
        });
        throw error;
      }
    }
  }
  return {};
}

export type CursorReceiveResult = { outcome: "delivered"; text: string } | { outcome: "delivered_by_hook" } | { outcome: "timeout" } | { outcome: "reader_gone" };
/**
 * 受信processの読み手（このprocessを背景で起こした親）が居るかを確かめる口。
 * 親が終わった後も受信processは残る。確かめずに回答を引き取ると、誰も読まないのに配送済みになる。
 */
export interface CursorReceiveReader {
  /** 読み手が居なくなった時に解決する。見張れない出力先では解決しない。 */
  readonly gone: Promise<void>;
  /** 今、読み手へ書けるか。 */
  probe(): Promise<boolean>;
}

export async function receiveCursorAnswer(hookRoot: string, deliveryId: string, timeoutMs = 86_400_000, reader?: CursorReceiveReader): Promise<CursorReceiveResult> {
  const id = deliveryIdSchema.parse(deliveryId);
  const dir = path.join(hookRoot, "deliveries", id);
  if (!fs.existsSync(dir)) throw new CursorDeliveryError("CURSOR_PARENT_DELIVERY_UNKNOWN", "No Cursor delivery record");
  const answerFile = path.join(dir, "answer.json");
  const waiting = new AbortController();
  let gone = false;
  void reader?.gone.then(() => { gone = true; waiting.abort(); });
  try {
    await waitForFileState(dir, () => fs.existsSync(answerFile) ? true : undefined, timeoutMs, waiting.signal);
  } catch (error) {
    if (error instanceof Error && error.message === "WAIT_FOR_FILE_TIMEOUT") return { outcome: "timeout" };
    if (error instanceof Error && error.message === "WAIT_FOR_FILE_ABORTED") return { outcome: "reader_gone" };
    throw error;
  }
  const answer = z.object({ delivery_id: z.string(), text: z.string() }).parse(JSON.parse(fs.readFileSync(answerFile, "utf8")));
  if (answer.delivery_id !== id) throw new CursorDeliveryError("CURSOR_PARENT_DELIVERY_MISMATCH", "The delivery ID of the stored answer does not match");
  // 引き取ると送り主は配送済みにする。読み手が居ない時は引き取らず、回答を置き場に残す。
  if (reader && (gone || !(await reader.probe()))) return { outcome: "reader_gone" };
  if (!claim(dir, "receiver")) {
    const failed = path.join(dir, "failed.json");
    if (fs.existsSync(failed)) {
      const value = JSON.parse(fs.readFileSync(failed, "utf8"));
      throw new CursorDeliveryError("CURSOR_PARENT_DELIVERY_UNCONFIRMED", "Cannot confirm the previous receive result. It was not resent automatically", value.outcome_unknown === true);
    }
    return { outcome: "delivered_by_hook" };
  }
  return { outcome: "delivered", text: answer.text };
}
