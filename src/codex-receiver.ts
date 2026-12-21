// Codex親への配送。公式App Serverのキュー（thread/queue/add）へ一度だけ入れる。
// 親が作業中なら製品の同期hook（PostToolUse／Stop）が同じturnへ取り込み、idleなら公式キューが通常の入力として届ける。
// 公式キューが番にするのは、どこかのCodexのprocessに載っている会話だけ。寝ている会話は、入れた後の見張り（codex-wake）が起こす。
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import * as path from "node:path";
import { CodexDeliveryError, SteerDeliveryError } from "./errors.js";
import { codexHookDirectory, type ProductProfile } from "./profile.js";
import { codexSpawnEnv, currentCodexDesktopBinary, realCodexHome, resolveCodexExecutable } from "./codex-binary.js";
import { finishCodexHookSubmission, assertCodexHookParentCurrent, assertCodexHooksReady, readCodexHookConfig, registerCodexHookInput, withdrawCodexHookInput } from "./codex-hook-state.js";
import { startCodexWakeWatch } from "./codex-wake.js";
import { withDeliveryEffect } from "./delivery-effect.js";

export interface CodexParent {
  thread_id: string;
  codex_home: string;
}

/** modelの引数ではなく、CodexがMCP要求へ付けるmetadataだけを宛先にする。 */
export function codexParentFromRequest(clientName: string | undefined, metadata: unknown): CodexParent | null {
  if (clientName !== "codex-mcp-client") return null;
  const threadId = (metadata as { threadId?: unknown } | undefined)?.threadId;
  if (typeof threadId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    throw new CodexDeliveryError("CODEX_PARENT_ID_UNAVAILABLE", "The MCP request has no parent threadId. Update to a matching Codex");
  }
  return { thread_id: threadId, codex_home: path.resolve(realCodexHome()) };
}

// testは実process境界をfixtureへ差し替える。MCPの公開パラメータには出さない。
export interface CodexReceiverRuntime {
  executable?: string;
  args?: string[];
  timeout_ms?: number;
  hook_directory?: string;
  /**
   * App Serverを起こす環境。省略すると、このprocessの環境。`CODEX_HOME`は常に`parent.codex_home`で上書きする。
   * PATHにこのprocessのnodeの場所が無い時は、頭へ足す（nodeで動くCodexの起動役を起こすため）。
   */
  env?: NodeJS.ProcessEnv;
  /**
   * キューへ入れた後に、寝ている会話を起こす見張りを起こすか。省略すると、`runtime`を渡さない呼び出し（製品の本番の道）でだけ起こす。
   * `runtime`を渡す呼び出し（試験のfixture）では、trueを渡した時だけ起こす。
   */
  wake?: boolean;
}

type Pending = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
};

export async function withCodexReceiver<T>(
  profile: ProductProfile,
  parent: CodexParent,
  action: (request: (method: string, params: unknown) => Promise<any>) => Promise<T>,
  runtime: CodexReceiverRuntime = {},
): Promise<T> {
  const config = runtime.executable ? null : readCodexHookConfig(profile);
  const executable = runtime.executable ?? (config?.enabled ? await currentCodexDesktopBinary(profile, config) : null) ?? resolveCodexExecutable();
  if (!executable) throw new CodexDeliveryError("CODEX_RECEIVER_UNAVAILABLE", "Cannot confirm the Codex executable");
  const child = spawn(executable, runtime.args ?? ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...codexSpawnEnv(runtime.env ?? process.env), CODEX_HOME: parent.codex_home },
    windowsHide: true,
  });
  const pending = new Map<number, Pending>();
  let sequence = 0;
  let stopped = false;
  let transportError: string | null = null;
  const failTransport = (message: string) => {
    transportError = message;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new CodexDeliveryError("CODEX_RECEIVER_TRANSPORT_FAILED", message, item.method === "thread/queue/add"));
    }
    pending.clear();
  };
  child.on("error", (error: NodeJS.ErrnoException) => failTransport(`Cannot start Codex (${error.code ?? "unknown"})`));
  child.stdin.on("error", (error: NodeJS.ErrnoException) => failTransport(`Writing to Codex failed (${error.code ?? "unknown"})`));
  const exited = new Promise<void>((resolve) => child.once("close", (code, signal) => {
    if (!stopped) failTransport(`The Codex connection ended (exit=${code}, signal=${signal})`);
    resolve();
  }));
  const reader = createInterface({ input: child.stdout });
  reader.on("line", (line) => {
    let value: any;
    try { value = JSON.parse(line); } catch {
      failTransport("Codex returned invalid JSON");
      return;
    }
    const item = pending.get(value?.id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(value.id);
    if (value.error) {
      item.reject(new CodexDeliveryError("CODEX_RECEIVER_REJECTED", typeof value.error.message === "string" ? value.error.message : "The official receiver rejected the request"));
    } else if ("result" in value) item.resolve(value.result);
    else item.reject(new CodexDeliveryError("CODEX_RECEIVER_INVALID_RESPONSE", "The official receiver response has no result", item.method === "thread/queue/add"));
  });
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    if (transportError) {
      reject(new CodexDeliveryError("CODEX_RECEIVER_TRANSPORT_FAILED", transportError));
      return;
    }
    const id = ++sequence;
    // A loop blocked past the deadline fires this timer before reading an answer already in the pipe.
    // setImmediate runs after this turn's poll phase, so that answer settles the request first.
    const timer = setTimeout(() => setImmediate(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      reject(new CodexDeliveryError("CODEX_RECEIVER_TIMEOUT", `Cannot confirm the response to ${method}`, method === "thread/queue/add"));
    }), runtime.timeout_ms ?? 15_000);
    pending.set(id, { resolve, reject, timer, method });
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
  try {
    await request("initialize", { clientInfo: { name: profile.codex_client_name, version: "1" }, capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
    return await action(request);
  } finally {
    stopped = true;
    for (const item of pending.values()) clearTimeout(item.timer);
    pending.clear();
    child.stdin.end();
    // stdio終了を公式processへ伝える。終了しない外部processだけを明示的に停止する。
    const terminate = setTimeout(() => child.kill("SIGKILL"), 2_000);
    await exited;
    clearTimeout(terminate);
    reader.close();
  }
}

export interface CodexParentThread { thread_id: string; cwd: string | null; source: unknown }

/** 送る前に、同じstoreの宛先と公式キューの対応を確認する。本文は保存・表示しない。確認したthreadのcwdとsourceを返す。 */
export async function verifyCodexParent(profile: ProductProfile, parent: CodexParent, runtime?: CodexReceiverRuntime): Promise<CodexParentThread> {
  return await withCodexReceiver(profile, parent, async (request) => {
    const response = await request("thread/read", { threadId: parent.thread_id, includeTurns: false });
    if (response?.thread?.id !== parent.thread_id) {
      throw new CodexDeliveryError("CODEX_PARENT_UNAVAILABLE", "Cannot confirm the parent thread in the same Codex environment");
    }
    const subagent = response.thread.source?.subAgent;
    if (subagent && typeof subagent === "object" && "thread_spawn" in subagent) {
      throw new CodexDeliveryError("CODEX_PARENT_UNSUPPORTED", "Codex native sub-agents do not accept queue input from an external process");
    }
    await request("thread/queue/list", { threadId: parent.thread_id, limit: 1 });
    const config = runtime ? (runtime.hook_directory ? readCodexHookConfig(profile, runtime.hook_directory) : null) : readCodexHookConfig(profile);
    if (config?.enabled) {
      assertCodexHookParentCurrent(profile, config);
      assertCodexHooksReady(profile, await request("hooks/list", { cwds: [response.thread.cwd] }), config.command, path.join(parent.codex_home, "hooks.json"));
    }
    return { thread_id: parent.thread_id, cwd: typeof response.thread.cwd === "string" ? response.thread.cwd : null, source: response.thread.source ?? null };
  }, runtime);
}

/**
 * 確定した本文を公式キューへ一度だけ入れる。受付IDを返す。受付の成否が不明な失敗はoutcome_unknownで区別する。
 * 入れた後、寝ている会話を起こす見張りを別のprocessで起こす（`startCodexWakeWatch`）。見張りの成否は、受付の結果を変えない。
 */
export async function submitCodexParentAnswer(
  profile: ProductProfile,
  parent: CodexParent,
  deliveryId: string,
  text: string,
  runtime?: CodexReceiverRuntime,
): Promise<{ queued_submission_id: string | null }> {
  parent = { ...parent };
  const root = runtime ? runtime.hook_directory : codexHookDirectory(profile);
  const hook = root && readCodexHookConfig(profile, root)?.enabled;
  if (hook) registerCodexHookInput(parent.codex_home, parent.thread_id, deliveryId, text, root);
  let accepted: { queued_submission_id: string };
  let asked = false;
  try { accepted = await withCodexReceiver(profile, parent, async (request) => {
    const result = await withDeliveryEffect(profile, { vendor: "codex", stage: "queue", delivery_ids: [deliveryId], endpoint: parent }, () => {
      asked = true;
      return request("thread/queue/add", {
      threadId: parent.thread_id,
      input: [{ type: "text", text, text_elements: [] }],
      clientUserMessageId: deliveryId,
      });
    });
    if (typeof result?.queuedSubmission?.id !== "string") {
      throw new CodexDeliveryError("CODEX_RECEIVER_INVALID_RESPONSE", "Cannot confirm the queue acceptance ID", true);
    }
    return { queued_submission_id: result.queuedSubmission.id };
  }, runtime); }
  catch (error) {
    if (hook) {
      // 受け口が断った時と、キューへ頼む前に止まった時は、キューに入っていない。所有記録を残すと、hookが走るまで同じ配送IDの渡し直しが通らない
      // （片付け済みの会話や止まっている会話では、hookが走らない）。受け付けたか分からない時は、hookが取り出せるように残す。
      const maybeQueued = error instanceof SteerDeliveryError ? error.outcome_unknown : asked;
      if (maybeQueued) finishCodexHookSubmission(parent.codex_home, parent.thread_id, deliveryId, root);
      else withdrawCodexHookInput(parent.codex_home, parent.thread_id, deliveryId, root);
    }
    throw error;
  }
  if (hook) finishCodexHookSubmission(parent.codex_home, parent.thread_id, deliveryId, root);
  if (runtime?.wake ?? !runtime) startCodexWakeWatch(profile, parent, deliveryId);
  return accepted;
}
