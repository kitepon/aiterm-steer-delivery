// Codexの設定領域にはhook登録だけを置き、配送の所有情報は製品のhook directoryが保持する。
// 製品ごとにdirectoryが分かれるので、同じ親threadへ複数の製品が配送しても互いの入力を取り出さない。
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { CodexDeliveryError } from "./errors.js";
import { codexHookDirectory, type ProductProfile } from "./profile.js";
import { processIsRunning, readProcessLineage, type RuntimeProcess } from "./process.js";
import { writeHookJson } from "./files.js";
export { writeHookJson };

const processSchema = z.object({ pid: z.number().int(), started_identity: z.string() });
export function codexHookConfigSchema(profile: ProductProfile) {
  return z.object({
    schema: z.literal(profile.codex_hook_schema), enabled: z.boolean(),
    codex_home: z.string(), binary: z.string(), command: z.string(), node: z.string(), hook: z.string(),
    stale_processes: z.array(processSchema),
  }).strict();
}
export type CodexHookConfig = {
  schema: string; enabled: boolean; codex_home: string; binary: string; command: string; node: string; hook: string;
  stale_processes: { pid: number; started_identity: string }[];
};

export function readCodexHookConfig(profile: ProductProfile, directory = codexHookDirectory(profile)): CodexHookConfig | null {
  try { return codexHookConfigSchema(profile).parse(JSON.parse(fs.readFileSync(path.join(directory, "config.json"), "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CodexDeliveryError("CODEX_HOOK_CONFIG_INVALID", `Cannot read the Codex hook settings of ${profile.display_name}`);
  }
}
export function codexInputDirectory(root: string, home: string, thread: string): string {
  z.uuid().parse(thread);
  const hash = createHash("sha256").update(fs.realpathSync(home)).digest("hex");
  return path.join(root, "inputs", hash, thread);
}
export const hookInputSchema = z.object({
  delivery_id: z.uuid(), thread_id: z.uuid(), text_sha256: z.string(),
}).strict();
export function answerDigest(text: string): string { return createHash("sha256").update(text).digest("hex"); }
export function registerCodexHookInput(home: string, thread: string, id: string, text: string, root: string): void {
  const input = hookInputSchema.parse({ delivery_id: id, thread_id: thread, text_sha256: answerDigest(text) });
  const directory = codexInputDirectory(root, home, thread);
  fs.mkdirSync(path.join(directory, "pending"), { recursive: true, mode: 0o700 });
  // 一つの配送IDを別の本文で再使用しない。送信前の所有記録は再送の指示にはしない。
  try { fs.writeFileSync(path.join(directory, "pending", `${id}.json`), JSON.stringify(input) + "\n", { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // 記録が在るのは、送っている最中・受け付けた後・受け付けたか分からない送信の後。この呼び出しでは何も送っていない。
    throw new CodexDeliveryError("CODEX_DELIVERY_DUPLICATE", "An ownership record for the same delivery ID already exists. The text was not sent");
  }
}
/** 公式キューへ入らなかった配送の所有記録を消す。呼ぶのは、その記録を書いた送信だけ。 */
export function withdrawCodexHookInput(home: string, thread: string, id: string, root: string): void {
  // settledを書いていないので、hookはこの記録に触っていない（片付けるのはsettledが在る記録、取り出すのはキューに在る項目だけ）。
  fs.rmSync(path.join(codexInputDirectory(root, home, thread), "pending", `${id}.json`), { force: true });
}
export function finishCodexHookSubmission(home: string, thread: string, id: string, root: string): void {
  const directory = codexInputDirectory(root, home, thread);
  const file = path.join(directory, "settled", `${id}.json`);
  writeHookJson(file, { delivery_id: id });
  if (!fs.existsSync(path.join(directory, "pending", `${id}.json`))) fs.rmSync(file, { force: true });
}
export function codexHookDeliveryState(home: string, thread: string, id: string, root: string): "sending" | "unknown" | null {
  if (!fs.existsSync(path.join(root, "inputs"))) return null;
  let value: any;
  // Codex環境が見つからない時も、claimが無い時と同じく追加の状態なしとする（Aitermの挙動）。
  try { value = JSON.parse(fs.readFileSync(path.join(codexInputDirectory(root, home, thread), "claims", `${z.uuid().parse(id)}.json`), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  // 所有権のlinkだけを作った段階では、公式キューからまだ削除していない。
  if (hookInputSchema.safeParse(value).success) return null;
  if (value.state === "unknown") return "unknown";
  if (value.state === "deleting") return processIsRunning(value.pid, value.started_identity) ? "sending" : "unknown";
  if (["emitted", "not_in_queue"].includes(value.state)) return null;
  throw new CodexDeliveryError("CODEX_HOOK_STATE_INVALID", "Cannot read the hook delivery state");
}

export function ownedCodexHooks(profile: ProductProfile, response: any, command: string, file: string): any[] {
  const rows = response?.data;
  if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(rows[0]?.hooks) || rows[0]?.errors?.length) {
    throw new CodexDeliveryError("CODEX_HOOK_UNAVAILABLE", "Cannot read the Codex hook settings through the official API");
  }
  const source = fs.realpathSync(file);
  const owned = rows[0].hooks.filter((hook: any) => hook.command === command && hook.sourcePath === source);
  for (const event of ["postToolUse", "stop"]) {
    const matches = owned.filter((hook: any) => hook.eventName === event);
    if (matches.length !== 1 || matches[0].async || matches[0].handlerType !== "command") {
      throw new CodexDeliveryError("CODEX_HOOK_UNAVAILABLE", `Cannot confirm the synchronous hook registration of ${profile.display_name}`);
    }
  }
  if (owned.length !== 2) throw new CodexDeliveryError("CODEX_HOOK_UNAVAILABLE", `The hook registration of ${profile.display_name} is duplicated`);
  return owned;
}
export function assertCodexHooksReady(profile: ProductProfile, response: any, command: string, file: string): void {
  if (ownedCodexHooks(profile, response, command, file).some(hook => !hook.enabled || !["trusted", "managed"].includes(hook.trustStatus))) {
    throw new CodexDeliveryError("CODEX_HOOK_UNTRUSTED", `The Codex hook of ${profile.display_name} is disabled or untrusted. Run ${profile.setup_command}`);
  }
}
export function assertCodexHookParentCurrent(profile: ProductProfile, config: CodexHookConfig, rows?: RuntimeProcess[], pid = process.pid): void {
  try { fs.accessSync(config.node, fs.constants.X_OK); fs.accessSync(config.hook, fs.constants.R_OK); }
  catch { throw new CodexDeliveryError("CODEX_HOOK_RUNTIME_UNAVAILABLE", `Cannot confirm the Codex parent hook executable. Run ${profile.setup_command}`); }
  if (!config.stale_processes.length) return;
  // 見るのは、このhookの先祖だけ。全processの一覧は取らない。
  const processes = new Map((rows ?? readProcessLineage(pid, 32)).map(row => [row.pid, row]));
  const seen = new Set<number>();
  let current = processes.get(pid);
  while (current && !seen.has(current.pid)) {
    seen.add(current.pid);
    if (config.stale_processes.some(stale => stale.pid === current!.pid && stale.started_identity === current!.started_identity)) {
      throw new CodexDeliveryError("CODEX_STEER_RESTART_REQUIRED", "The parent Codex was already running before the hook was installed. Quit it completely and restart it");
    }
    current = processes.get(current.parent_pid);
  }
}
