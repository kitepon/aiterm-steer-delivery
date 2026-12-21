// 親の同期hookだけが、公式キューにある自製品の入力を同じターンの入力へ移す。
// 自製品の所有記録（pending）があり、本文のhashが一致する項目だけを取り出す。利用者や他製品の入力には触れない。
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { realCodexHome, currentCodexDesktopBinary } from "./codex-binary.js";
import { withCodexReceiver, type CodexReceiverRuntime } from "./codex-receiver.js";
import { CodexDeliveryError } from "./errors.js";
import { readProcessIdentities } from "./process.js";
import { codexHookDirectory, type ProductProfile } from "./profile.js";
import { answerDigest, codexInputDirectory, hookInputSchema, readCodexHookConfig, writeHookJson } from "./codex-hook-state.js";
import { withDeliveryEffect } from "./delivery-effect.js";

export async function runCodexResultHook(profile: ProductProfile, input: unknown, emit: (value: object) => Promise<void>, options: {
  directory?: string; codex_home?: string; runtime?: CodexReceiverRuntime;
  identity?: () => { pid: number; started_identity: string | null } | undefined;
} = {}): Promise<void> {
  const event = z.object({ session_id: z.uuid(), turn_id: z.string().min(1),
    hook_event_name: z.enum(["PostToolUse", "Stop"]) }).parse(input);
  const root = options.directory ?? codexHookDirectory(profile);
  const config = readCodexHookConfig(profile, root);
  if (!config?.enabled) { await emit({}); return; }
  const home = options.codex_home ?? realCodexHome();
  if (fs.realpathSync(home) !== fs.realpathSync(config.codex_home)) {
    throw new CodexDeliveryError("CODEX_HOOK_HOME_MISMATCH", "The Codex environment of the hook and the delivery settings do not match");
  }
  const directory = codexInputDirectory(root, home, event.session_id);
  const pending = path.join(directory, "pending");
  if (!fs.existsSync(pending) || !fs.readdirSync(pending).length) { await emit({}); return; }
  const claims = path.join(directory, "claims");
  fs.mkdirSync(claims, { recursive: true, mode: 0o700 });
  const taken: { file: string; delivery_id: string; text: string }[] = [];
  const own = options.identity ? options.identity() : readProcessIdentities([process.pid])[0];
  if (!own || own.started_identity === null) throw new CodexDeliveryError("CODEX_HOOK_PROCESS_UNAVAILABLE", "Cannot confirm the receiving hook process");
  const identity = { pid: own.pid, started_identity: own.started_identity };
  try {
    await withCodexReceiver(profile, { thread_id: event.session_id, codex_home: home }, async request => {
      // 削除でoffsetが動くため、全ページを読んでから取り出す。
      const entries: any[] = [];
      let cursor: string | null = null;
      do {
        const page = await request("thread/queue/list", { threadId: event.session_id, cursor, limit: 100 });
        if (!Array.isArray(page?.data) || !(page.nextCursor === null || typeof page.nextCursor === "string")) {
          throw new CodexDeliveryError("CODEX_HOOK_QUEUE_INVALID", "Cannot recognize the official queue list response");
        }
        entries.push(...page.data); cursor = page.nextCursor;
      } while (cursor);
      const queued = new Set(entries.map(entry => entry.clientUserMessageId));
      // 送信processが終了し、キューに残っていない所有記録を消す。投入中は触らない。
      for (const name of fs.readdirSync(pending)) {
        const ack = path.join(directory, "settled", name);
        if (name.endsWith(".json") && !queued.has(name.slice(0, -5)) && fs.existsSync(ack)) {
          fs.rmSync(path.join(pending, name), { force: true }); fs.rmSync(ack, { force: true });
        }
      }
      for (const entry of entries) {
        const id = z.uuid().safeParse(entry.clientUserMessageId);
        if (!id.success) continue;
        const source = path.join(pending, `${id.data}.json`);
        let owner;
        try { owner = hookInputSchema.parse(JSON.parse(fs.readFileSync(source, "utf8"))); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        const text = entry.input?.length === 1 && entry.input[0].type === "text" ? entry.input[0].text : undefined;
        if (owner.delivery_id !== id.data || owner.thread_id !== event.session_id || typeof text !== "string" || answerDigest(text) !== owner.text_sha256) {
          throw new CodexDeliveryError("CODEX_HOOK_INPUT_CHANGED", `The delivery record of ${profile.display_name} does not match the queue text. Nothing was taken out`);
        }
        const file = path.join(claims, `${id.data}.json`);
        // 同時hookが同じ回答を取り出すことを防ぎ、中断したclaimは自動再送しない。
        try { fs.linkSync(source, file); fs.unlinkSync(source); }
        catch (error) { if (["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) continue; throw error; }
        fs.rmSync(path.join(directory, "settled", `${id.data}.json`), { force: true });
        const item = { file, delivery_id: id.data, text };
        taken.push(item);
        writeHookJson(file, { ...owner, text, state: "deleting", turn_id: event.turn_id, queued_submission_id: entry.id,
          pid: identity.pid, started_identity: identity.started_identity });
        const result = await withDeliveryEffect(profile, { vendor: "codex", stage: "dequeue", delivery_ids: [id.data],
          endpoint: { thread_id: event.session_id, codex_home: home }, native_context: { session_id: event.session_id, turn_id: event.turn_id, hook_event_name: event.hook_event_name } },
        () => request("thread/queue/delete", { threadId: event.session_id, queuedSubmissionId: entry.id }));
        if (typeof result?.deleted !== "boolean") throw new CodexDeliveryError("CODEX_HOOK_QUEUE_INVALID", "Cannot confirm the result of the queue deletion", true);
        if (!result.deleted) {
          writeHookJson(file, { ...owner, state: "not_in_queue", turn_id: event.turn_id });
          taken.pop();
        }
      }
    }, options.runtime ?? { executable: await currentCodexDesktopBinary(profile, config, { directory: root }), timeout_ms: 5_000 });
    const text = taken.map(item => item.text).join("\n\n");
    const output = !taken.length ? {} : event.hook_event_name === "Stop"
      ? { decision: "block", reason: text }
      : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } };
    if (taken.length) await withDeliveryEffect(profile, { vendor: "codex", stage: "emit", delivery_ids: taken.map(item => item.delivery_id),
      endpoint: { thread_id: event.session_id, codex_home: home }, native_context: { session_id: event.session_id, turn_id: event.turn_id, hook_event_name: event.hook_event_name } }, () => emit(output));
    else await emit(output);
    for (const item of taken) writeHookJson(item.file, { delivery_id: item.delivery_id, state: "emitted", turn_id: event.turn_id, text: item.text });
  } catch (error) {
    for (const item of taken) writeHookJson(item.file, { delivery_id: item.delivery_id, state: "unknown", turn_id: event.turn_id, text: item.text });
    throw error;
  }
}
