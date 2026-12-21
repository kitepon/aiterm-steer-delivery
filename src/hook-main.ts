// 製品のhook入口から呼ぶ本体。入口ファイルは「import して呼ぶだけ」にし、hook commandのpathは製品が持つ。
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityHookRoot, claudeHookRoot, cursorHookRoot, type ProductProfile } from "./profile.js";
import { runCodexResultHook } from "./codex-hooks.js";
import { prepareClaudeHookRequest, runClaudeResultHook, closeClaudeParentSession } from "./claude-receiver.js";
import { handleCursorHook, parseCursorHookInput } from "./cursor-receiver.js";
import { handleAntigravityHook } from "./antigravity-receiver.js";
import { withoutBom } from "./files.js";
import { runCursorReceive, stdoutOutput } from "./cursor-receive.js";
import { bindAntigravityChannel, channelReceiveProcess, closeClaudeSessionChannels, handleCursorChannelHook, receiveFromChannel, runClaudeChannelWaiter, takeAntigravityChannelTexts } from "./channel.js";
import { DeliveryAdmissionError } from "./delivery-effect.js";

async function readStdin(): Promise<string> {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  return withoutBom(input);
}

/** Codexの同期hook（PostToolUse／Stop）。stdoutはCodexの公式hook出力だけに使う。失敗をStop継続のexit 2に変換しない。 */
export async function runCodexHookMain(profile: ProductProfile, directory: string | undefined = process.argv[2]): Promise<void> {
  try {
    const input = await readStdin();
    await runCodexResultHook(profile, JSON.parse(input), value => new Promise<void>((resolve, reject) => {
      process.stdout.write(JSON.stringify(value) + "\n", error => error ? reject(error) : resolve());
    }), { directory });
  } catch (error) {
    process.stderr.write(`CODEX_PARENT_HOOK_FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

/**
 * Claude Codeが起動する公式hook（PreToolUse／PostToolUse／Stop／SessionEnd）。本文はstderrへ返す。
 * Grokは共有の`~/.claude/settings.json`のhookも動かす。Grokの親への配送はhookを使わないので、Grokからの起動では何もせず0で終わる。
 * 失敗の2を返すと、GrokはStopを「止めずに続ける」、PreToolUseを「拒否」と読む。見分けは、Grokだけが入力へ入れる`hookEventName`。
 */
export async function runClaudeHookMain(profile: ProductProfile, root: string = claudeHookRoot(profile)): Promise<void> {
  const started = Date.now();
  let event: unknown = null, failure: unknown, foreign = false;
  try {
    event = JSON.parse(await readStdin());
    // Grokの起動では何も記録しない（共有のsettingsのhookが動いただけ）。
    if (event !== null && typeof event === "object" && typeof (event as { hookEventName?: unknown }).hookEventName === "string") { foreign = true; return; }
    if (profile.delivery_admission && profile.channels)
      throw new DeliveryAdmissionError("DELIVERY_ADMISSION_UNSUPPORTED", "The channel input execution port is not connected");
    const write = (text: string) => new Promise<void>((resolve, reject) => {
      process.stderr.write(text, error => error ? reject(error) : resolve());
    });
    switch ((event as { hook_event_name?: unknown } | null)?.hook_event_name) {
      case "PreToolUse": prepareClaudeHookRequest(event, root); break;
      case "PostToolUse":
        if (profile.delivery_admission) {
          let signaled = false;
          const code = await runClaudeResultHook(profile, event, write, root, { resume: value => { process.exitCode = value; signaled = true; } });
          if (!signaled) process.exitCode = code;
        } else process.exitCode = await runClaudeResultHook(profile, event, write, root);
        // 単発の依頼が無いtoolの返りでは、channelの待機を張る（長く続く受信を使う製品だけ）。
        if (process.exitCode === 0 && profile.channels) process.exitCode = await runClaudeChannelWaiter(profile, event, write);
        break;
      case "Stop":
        if (!profile.channels) throw new Error("CLAUDE_PARENT_HOOK_EVENT_INVALID: unsupported hook");
        process.exitCode = await runClaudeChannelWaiter(profile, event, write);
        break;
      case "SessionStart":
        // 会話が起動し直して再開された時は、番が1つも回らないうちから、前のprocessが開いたchannelの待機を張る。
        // 開いているchannelが無い会話（新しい会話、/clearの後）では、何もせず0で終わる。
        if (!profile.channels) throw new Error("CLAUDE_PARENT_HOOK_EVENT_INVALID: unsupported hook");
        process.exitCode = await runClaudeChannelWaiter(profile, event, write);
        break;
      case "SessionEnd":
        closeClaudeParentSession(event, root);
        if (profile.channels) closeClaudeSessionChannels(profile, event);
        break;
      default: throw new Error("CLAUDE_PARENT_HOOK_EVENT_INVALID: unsupported hook");
    }
  } catch (error) {
    failure = error;
    process.stderr.write(`${error instanceof Error ? error.message : "CLAUDE_PARENT_HOOK_FAILED"}\n`);
    // PostToolUse exit 2 is a resume signal, not a safe admission refusal.
    process.exitCode = profile.delivery_admission ? 1 : 2;
  } finally {
    if (!foreign) recordClaudeHookEvent(root, event, started, failure);
  }
}

/**
 * hookの実行記録を`<hook root>/hook-events.log`へ1行JSONで足す（Claude・Cursor・Antigravity共通）。event名・会話ID・tool_use_id・所要・終了code・
 * 失敗の符号だけで、本文・引数・tool出力・stdin・エラーの文は書かない。記録の失敗でhookの結果を変えない。
 */
function recordHookEvent(root: string | undefined, event: unknown, started: number, failure: unknown,
  ids: { eventKey: string; idKeys: [outKey: string, inKey: string][]; toolUse?: boolean }): void {
  if (!root) return;
  try {
    const input = event !== null && typeof event === "object" && !Array.isArray(event) ? event as Record<string, unknown> : {};
    const safe = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value) ? value : null;
    const message = failure instanceof Error ? failure.message : failure === undefined ? "" : "HOOK_FAILED";
    const code = (failure as { delivery_code?: unknown } | undefined)?.delivery_code;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = path.join(root, "hook-events.log");
    // shortcut: 1MBを超えたら前の世代を1つだけ残して入れ替える, 長い保全が要る時に世代管理へ上げる
    try { if (fs.statSync(file).size > 1_000_000) fs.renameSync(file, `${file}.1`); } catch { /* まだ無い */ }
    fs.appendFileSync(file, JSON.stringify({
      at: new Date(started).toISOString(), event: safe(input[ids.eventKey], /^[A-Za-z]{1,32}$/u),
      ...Object.fromEntries(ids.idKeys.map(([out, key]) => [out, safe(input[key], /^[A-Za-z0-9._:-]{1,200}$/u)])),
      ...(ids.toolUse ? { tool_use_id: safe(input.tool_use_id, /^[A-Za-z0-9_-]{1,160}$/u) } : {}),
      ms: Date.now() - started, exit: process.exitCode ?? 0,
      code: typeof code === "string" ? code : (failure === undefined ? null : (/^[A-Z][A-Z0-9_]*/u.exec(message)?.[0] ?? "FAILED")),
    }) + "\n", { mode: 0o600 });
  } catch { /* 記録の失敗でhookを止めない */ }
}

const recordClaudeHookEvent = (root: string, event: unknown, started: number, failure: unknown) =>
  recordHookEvent(root, event, started, failure, { eventKey: "hook_event_name", idKeys: [["session_id", "session_id"]], toolUse: true });

/** 複数のrootへ記録しない。既にある置き場があればそこへ、無ければ先頭へ1か所だけ。 */
function logRoot(roots: readonly string[]): string | undefined {
  return roots.find(each => fs.existsSync(each)) ?? roots[0];
}

function lenientJson(input: string): unknown {
  try { return JSON.parse(withoutBom(input)); } catch { return null; }
}

/**
 * Cursorが起動する公式hook。差し込み文をstdoutのJSONへ返す。
 * rootを複数渡すと、各置き場で結び付けと差し込みを行う。Cursor CLIはMCPを削った環境で起動し、hookは画面側の環境で起動するため、
 * 環境から置き場を決める製品はMCPとhookで置き場が割れる。配送記録の無い置き場では何もしない。
 */
export async function runCursorHookMain(profile: ProductProfile, root: string | readonly string[] = cursorHookRoot(profile)): Promise<void> {
  const started = Date.now();
  const roots = typeof root === "string" ? [root] : [...new Set(root)];
  let input = "", failure: unknown;
  try {
    input = await readStdin();
    // Malformed input is a coded error even when no root is given.
    parseCursorHookInput(input);
    if (profile.delivery_admission) {
      if (roots.length !== 1 || profile.channels)
        throw new DeliveryAdmissionError("DELIVERY_ADMISSION_UNSUPPORTED", "The Cursor output port for multiple scopes/channels is not connected");
      let emitted = false;
      const result = await handleCursorHook(profile, input, roots[0], async value => {
        await new Promise<void>((resolve, reject) => process.stdout.write(`${JSON.stringify(value)}\n`, error => error ? reject(error) : resolve()));
        emitted = true;
      });
      if (!emitted) process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    const result: Record<string, unknown> = {};
    for (const each of roots) {
      const found = await handleCursorHook(profile, input, each);
      if (typeof found.additional_context === "string") {
        result.additional_context = typeof result.additional_context === "string" ? `${result.additional_context}\n\n${found.additional_context}` : found.additional_context;
      }
    }
    if (profile.channels) {
      const event = lenientJson(input);
      if (event !== null && typeof event === "object") {
        await handleCursorChannelHook(profile, event as Record<string, unknown>, text => {
          result.additional_context = typeof result.additional_context === "string" ? `${result.additional_context}\n\n${text}` : text;
        });
      }
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    failure = error;
    process.stderr.write(`${error instanceof Error ? error.message : "CURSOR_PARENT_HOOK_FAILED"}\n`);
    process.exitCode = 2;
  } finally {
    recordHookEvent(logRoot(roots), lenientJson(input), started, failure, { eventKey: "hook_event_name", idKeys: [["conversation_id", "conversation_id"]] });
  }
}

/** Cursor親の背景受信。 */
export async function runCursorReceiveMain(profile: ProductProfile, argv: string[] = process.argv.slice(2), root: string | readonly string[] = cursorHookRoot(profile)): Promise<void> {
  try {
    process.exitCode = await runCursorReceive(root, argv, undefined, undefined, profile);
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, code: "CURSOR_PARENT_RECEIVE_FAILED", message: error instanceof Error ? error.message : "cursor-parent-receive: operation failed" }) + "\n");
    process.exitCode = 1;
  }
}

/**
 * channelの背景受信（Cursorのidle時、Grok等）。受け取った本文を1行のJSONで出して終わる（0=受取、3=期限切れ、4=閉鎖、1=誤り）。
 * 受取と期限切れの結果には、同じ受信を張り直すための next_wait_process を付ける。
 */
export async function runChannelReceiveMain(profile: ProductProfile, argv: string[] = process.argv.slice(2), script: string | undefined = process.argv[1]): Promise<void> {
  // The output also tells whether the parent that started this receiver is still reading (like the Cursor receiver).
  const output = stdoutOutput();
  const emit = (value: unknown) => output.emitStrict(value);
  try {
    if (argv.length !== 2 || argv[0] !== "--channel" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(argv[1])) {
      await output.emit({ ok: false, code: "CHANNEL_RECEIVE_USAGE", message: "usage: <receive> --channel <uuid>" });
      process.exitCode = 1;
      return;
    }
    const next = script ? channelReceiveProcess(script, argv[1]) : null;
    const result = await receiveFromChannel(profile, argv[1], {
      reader: output,
      emit: value => emit(value.outcome === "closed" ? value : { ...value, next_wait_process: next }),
    });
    // No reader: nothing was printed and no text was taken; it stays queued for the next receiver.
    process.exitCode = result.outcome === "delivered" ? 0 : result.outcome === "timeout" ? 3 : result.outcome === "reader_gone" ? 5 : 4;
  } catch (error) {
    await output.emit({ ok: false, code: "CHANNEL_RECEIVE_FAILED", message: error instanceof Error ? error.message : "channel receive failed" });
    process.exitCode = 1;
  } finally {
    output.close();
  }
}

/** Antigravityが起動する公式hook（PostToolUse / PreInvocation / Stop）。結合と、届いた回答の差し込み（injectSteps / continue）を行う。 */
export async function runAntigravityHookMain(profile: ProductProfile, root: string = antigravityHookRoot(profile)): Promise<void> {
  const started = Date.now();
  let input = "", failure: unknown;
  try {
    input = await readStdin();
    const output = await handleAntigravityHook(profile, input, root, profile.channels ? {
      bindChannel: (conv, toolName, digest, requestId) => bindAntigravityChannel(profile, conv, toolName, digest, requestId),
      takeChannelTexts: conv => takeAntigravityChannelTexts(profile, conv),
    } : {});
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    failure = error;
    // Antigravity must always get a JSON object. Malformed input is not a failure of the CLI, so it exits 0 (the code is in hook-events.log).
    process.stdout.write("{}\n");
    if ((error as { delivery_code?: unknown } | null)?.delivery_code !== "ANTIGRAVITY_HOOK_INPUT_INVALID") {
      process.stderr.write(`${error instanceof Error ? error.message : "ANTIGRAVITY_PARENT_HOOK_FAILED"}\n`);
      process.exitCode = 1;
    }
  } finally {
    recordHookEvent(root, lenientJson(input), started, failure, { eventKey: "hookEventName", idKeys: [["conversation_id", "conversationId"]] });
  }
}

/** 入口ファイルが直接起動されたか（importされただけでは動かない）。Windowsは大文字小文字を区別しない。 */
export function isDirectExecution(moduleUrl: string, entry: string | undefined = process.argv[1]): boolean {
  if (!entry) return false;
  try {
    const a = fs.realpathSync(entry);
    const b = fs.realpathSync(fileURLToPath(moduleUrl));
    if (a === b) return true;
    return process.platform === "win32" && a.toLowerCase() === b.toLowerCase();
  } catch {
    return false;
  }
}
