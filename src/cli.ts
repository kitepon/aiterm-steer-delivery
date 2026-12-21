#!/usr/bin/env node
// Node以外の製品（Python等）がsteer配送を使うための入口。結果はstdoutへ1行のJSONで返す。
// 製品の識別情報はJSONファイル（--profile）で渡す。state_root・config_rootは絶対pathの文字列にする。
//
//   aiterm-steer-delivery --profile <file> codex parent --client <name> --meta <json>
//   aiterm-steer-delivery --profile <file> codex verify --thread <uuid> [--codex-home <dir>]   → thread{thread_id,cwd,source}
//   aiterm-steer-delivery --profile <file> codex submit --thread <uuid> --delivery <uuid> --text-file <file|-> [--codex-home <dir>]
//   aiterm-steer-delivery --profile <file> codex state  --thread <uuid> --delivery <uuid> [--codex-home <dir>]   → state と、見張りが終わっていれば wake（寝ている会話を起こした結果）
//   aiterm-steer-delivery --profile <file> codex wake   --thread <uuid> --delivery <uuid> [--delay-ms <n>] [--codex-home <dir>]   → wake（今すぐ見直して、寝ていれば起こす）
//   aiterm-steer-delivery --profile <file> codex setup <enable|disable|status>
//
// codex setupは、Codexのhookから起動する入口（codex-hook.js）と製品の識別情報をhook directoryへ置いて登録する。
// 失敗は {ok:false, code, message, outcome_unknown} を返し、exit 1。
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ProductProfile } from "./profile.js";
import { codexHookDirectory } from "./profile.js";
import { realCodexHome } from "./codex-binary.js";
import { codexParentFromRequest, submitCodexParentAnswer, verifyCodexParent, type CodexParent } from "./codex-receiver.js";
import { codexHookDeliveryState } from "./codex-hook-state.js";
import { readCodexWakeResult, wakeCodexParentIfAsleep } from "./codex-wake.js";
import { configureCodexSteer } from "./codex-setup.js";
import { isDirectExecution } from "./hook-main.js";

const profileFileSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/), display_name: z.string().min(1), setup_command: z.string().min(1),
  codex_steer_command: z.string().min(1), mcp_server: z.string().min(1), dispatch_tools: z.array(z.string().min(1)),
  state_root: z.string().refine(value => path.isAbsolute(value)), config_root: z.string().refine(value => path.isAbsolute(value)),
  hooks: z.object({ codex: z.string().min(1), claude: z.string().min(1), cursor: z.string().min(1), antigravity: z.string().min(1).optional() }).strict(),
  codex_client_name: z.string().min(1), codex_hook_schema: z.string().min(1), backup_suffix: z.string().min(1),
  channels: z.unknown().optional(), delivery_admission: z.unknown().optional(),
}).strict();

export const CLI_USAGE_TEXT = `Usage: aiterm-steer-delivery --profile <file> codex <command> [options]

Commands:
  parent --client <name> --meta <json>                  Resolve the parent Codex conversation from an MCP request
  verify --thread <uuid> [--codex-home <dir>]           Verify that the parent thread exists
  submit --thread <uuid> --delivery <uuid> --text-file <file|-> [--codex-home <dir>]
                                                        Queue an answer for the parent thread
  state  --thread <uuid> --delivery <uuid> [--codex-home <dir>]
                                                        Show the delivery state (and the wake result when finished)
  wake   --thread <uuid> --delivery <uuid> [--delay-ms <n>] [--codex-home <dir>]
                                                        Wake a sleeping parent conversation now
  setup  [enable|disable|status]                        Enable, disable or inspect Steer in Codex (default: status)

Options:
  --profile <file>   Product profile JSON (required)
  -h, --help         Show this help (exit 0)

Output is one JSON line on stdout; failures are {ok:false, code, message, outcome_unknown} with exit 1.`;

function usageError(message: string): Error {
  return Object.assign(new Error(message), { delivery_code: "CLI_USAGE" });
}

export function loadProfile(file: string): ProductProfile {
  let value: z.infer<typeof profileFileSchema>;
  try { value = profileFileSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))); }
  catch (error) {
    if (error instanceof z.ZodError) throw usageError(`Invalid profile ${file}: ${error.issues.map(issue => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`);
    if (error instanceof SyntaxError) throw usageError(`Profile ${file} is not valid JSON: ${error.message}`);
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "EISDIR") throw usageError(`Cannot read profile file: ${file}`);
    throw error;
  }
  return { ...value, state_root: () => value.state_root, config_root: () => value.config_root } as ProductProfile;
}

/** Parses "--flag value" pairs; an unknown flag, a stray word or a missing value is a CLI_USAGE error. */
function parseFlags(args: string[], allowed: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    if (!allowed.includes(name)) throw usageError(`Unknown option or argument: ${name}. Allowed: ${allowed.join(", ") || "(none)"}`);
    const value = args[index + 1];
    if (value === undefined || (value.startsWith("-") && value !== "-")) throw usageError(`${name} needs a value`);
    if (flags.has(name)) throw usageError(`${name} was given more than once`);
    flags.set(name, value);
  }
  return flags;
}
function required(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined) throw usageError(`${name} is missing`);
  return value;
}
function uuid(flags: Map<string, string>, name: string): string {
  const value = required(flags, name);
  if (!z.uuid().safeParse(value).success) throw usageError(`${name} must be a UUID: ${value}`);
  return value;
}
function parent(flags: Map<string, string>): CodexParent {
  return { thread_id: uuid(flags, "--thread"), codex_home: path.resolve(flags.get("--codex-home") ?? realCodexHome()) };
}
async function readText(source: string): Promise<string> {
  if (source !== "-") {
    try { return fs.readFileSync(source, "utf8"); }
    catch (error) { throw usageError(`Cannot read --text-file ${source}: ${(error as NodeJS.ErrnoException).code ?? "error"}`); }
  }
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

export function helpRequested(argv: string[]): boolean {
  return argv.includes("--help") || argv.includes("-h");
}

export async function runCli(argv: string[]): Promise<unknown> {
  if (argv.length === 0) throw usageError(`No command given.\n${CLI_USAGE_TEXT}`);
  const profileIndex = argv.indexOf("--profile");
  if (profileIndex < 0) throw usageError(`--profile is missing\n${CLI_USAGE_TEXT}`);
  const profilePath = argv[profileIndex + 1];
  if (profilePath === undefined || profilePath.startsWith("-")) throw usageError("--profile needs a file");
  const rest = argv.filter((_, index) => index !== profileIndex && index !== profileIndex + 1);
  const [kind, command, ...args] = rest;
  if (kind !== "codex") throw usageError(`Only codex is supported (got: ${kind ?? "nothing"})\n${CLI_USAGE_TEXT}`);
  const known = ["parent", "verify", "submit", "state", "wake", "setup"];
  if (!known.includes(command ?? "")) throw usageError(`Unsupported command: ${command ?? "(none)"}. Use one of: ${known.join(", ")}`);
  const codexHome = "--codex-home";
  const profile = loadProfile(profilePath);
  switch (command) {
    case "parent": {
      const flags = parseFlags(args, ["--client", "--meta"]);
      let meta: unknown = null;
      try { meta = JSON.parse(flags.get("--meta") ?? "null"); } catch { throw usageError("--meta must be valid JSON"); }
      return { parent: codexParentFromRequest(required(flags, "--client"), meta) };
    }
    case "verify": return { verified: true, thread: await verifyCodexParent(profile, parent(parseFlags(args, ["--thread", codexHome]))) };
    case "submit": {
      const flags = parseFlags(args, ["--thread", "--delivery", "--text-file", codexHome]);
      const target = parent(flags);
      const delivery = uuid(flags, "--delivery");
      const text = await readText(required(flags, "--text-file"));
      return await submitCodexParentAnswer(profile, target, delivery, text);
    }
    case "state": {
      const flags = parseFlags(args, ["--thread", "--delivery", codexHome]);
      const target = parent(flags);
      const delivery = uuid(flags, "--delivery");
      const wake = readCodexWakeResult(profile, delivery);
      return { state: codexHookDeliveryState(target.codex_home, target.thread_id, delivery, codexHookDirectory(profile)), ...(wake ? { wake } : {}) };
    }
    case "wake": {
      const flags = parseFlags(args, ["--thread", "--delivery", "--delay-ms", codexHome]);
      const delay = flags.get("--delay-ms");
      const delayMs = delay === undefined ? 0 : Number(delay);
      if (!Number.isInteger(delayMs) || delayMs < 0) throw usageError(`--delay-ms must be a non-negative integer: ${delay}`);
      return { wake: await wakeCodexParentIfAsleep(profile, parent(flags), uuid(flags, "--delivery"), { delay_ms: delayMs }) };
    }
    default: {
      const [action = "status", ...extra] = args;
      if (!["enable", "disable", "status"].includes(action) || extra.length > 0) throw usageError(`setup takes one of: enable, disable, status (got: ${args.join(" ")})`);
      // The Codex hook entry reads the product identity from the hook directory.
      const directory = codexHookDirectory(profile);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.copyFileSync(profilePath, path.join(directory, "profile.json"));
      return await configureCodexSteer(profile, action as "enable" | "disable" | "status", { hook: fileURLToPath(new URL("./codex-hook.js", import.meta.url)) });
    }
  }
}

if (isDirectExecution(import.meta.url)) {
  try {
    if (helpRequested(process.argv.slice(2))) { process.stdout.write(CLI_USAGE_TEXT + "\n"); process.exit(0); }
    process.stdout.write(JSON.stringify({ ok: true, ...(await runCli(process.argv.slice(2)) as object) }) + "\n");
  } catch (error) {
    const value = error as { delivery_code?: string; code?: unknown; outcome_unknown?: boolean; message?: string };
    process.stdout.write(JSON.stringify({ ok: false, code: value.delivery_code ?? (typeof value.code === "string" ? value.code : "CLI_FAILED"),
      message: value.message ?? String(error), outcome_unknown: value.outcome_unknown === true }) + "\n");
    process.exitCode = 1;
  }
}
