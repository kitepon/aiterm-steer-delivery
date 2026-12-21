// OSのprocess表。PIDの再利用を見分けるため、開始時刻（started_identity）と組にして扱う。
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { resolveWindowsPowerShell7 } from "./windows.js";

const isWin = process.platform === "win32";
class ProcessTableError extends Error {
  readonly code = 2;
}

function processReadError(probe: string, failure: string, result: SpawnSyncReturns<string>): ProcessTableError {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  // Native messages and output can contain argv and credentials.
  const detail = { component: "aiterm-steer-delivery", probe, code: result.error
    ? (code && ["ETIMEDOUT", "ENOBUFS", "EAGAIN", "ENOENT", "EACCES", "ENOMEM", "EMFILE", "ENFILE", "E2BIG", "EPERM"].includes(code) ? code : "UNKNOWN") : null,
    status: result.status ?? null, signal: result.signal ?? null,
    stdout_bytes: Buffer.byteLength(result.stdout ?? ""), stderr_bytes: Buffer.byteLength(result.stderr ?? "") };
  return new ProcessTableError(`${failure} ${JSON.stringify(detail)}`);
}

export interface NativeProcessIdentity {
  pid: number;
  process_group_id: number | null;
  started_identity: string;
  argv_digest: string;
}

export interface RuntimeProcess extends NativeProcessIdentity {
  executable?: string;
  parent_pid: number;
  cpu_seconds: number;
  command: string;
  stopped: boolean | null;
}

export function processIdentity(process: RuntimeProcess): NativeProcessIdentity {
  return {
    pid: process.pid, process_group_id: process.process_group_id,
    started_identity: process.started_identity, argv_digest: process.argv_digest,
  };
}

export function parseCpuTime(value: string): number {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
  if (!match) throw new ProcessTableError("Cannot recognize the process CPU time format");
  return Number(match[1] ?? 0) * 86400 + Number(match[2] ?? 0) * 3600
    + Number(match[3]) * 60 + Number(match[4]);
}

export function parsePosixProcessTable(text: string): RuntimeProcess[] {
  return text.split("\n").filter(line => line.trim()).map(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) throw new ProcessTableError("Cannot recognize the process list format");
    const command = match[7].trim();
    return {
      pid: Number(match[1]), parent_pid: Number(match[2]), process_group_id: Number(match[3]),
      stopped: match[4].includes("T"),
      started_identity: match[5].trim(), cpu_seconds: parseCpuTime(match[6]), command,
      argv_digest: createHash("sha256").update(command).digest("hex"),
    };
  });
}

/** hookのcommandを動かすshell。Claude Codeは`sh -c`（POSIX）、PowerShellかGit Bash（Windows）を使う。 */
const HOOK_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "busybox", "pwsh", "powershell", "cmd"]);

function executableName(row: RuntimeProcess): string {
  const source = row.executable || (row.command.startsWith('"') ? row.command.slice(1).split('"')[0] : row.command.split(/\s+/u)[0]);
  return (source.split(/[\\/]/u).pop() ?? "").replace(/^-/u, "").replace(/\.exe$/iu, "").toLowerCase();
}

/**
 * hookを起動したharnessのprocess。shellを通す形のhookでは、harnessとhookの間にshellが挟まる。
 * 挟まったshellはhookと一緒に終わるので、`pid`から先祖をたどり、shellでない最初のprocessを返す。
 */
export function hookOwnerProcess(rows: readonly RuntimeProcess[], pid: number): RuntimeProcess | undefined {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  let current = byPid.get(pid);
  for (let depth = 0; current && depth < 4 && HOOK_SHELLS.has(executableName(current)); depth += 1) current = byPid.get(current.parent_pid);
  return current;
}

/** そのpidのprocessが今あるか。OSへ直接聞き、processを起こさない。権限が無くて触れないprocessも「ある」と読む。 */
export function processExists(pid: number): boolean {
  // 0以下はprocess groupを指す。
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function windowsCommand(script: string): { file: string; args: string[] } {
  const source = ["$ErrorActionPreference='Stop'", "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)", script].join("\n");
  return { file: resolveWindowsPowerShell7(), args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")] };
}
const WINDOWS_LIMITS = { timeout: 15000, maxBuffer: 16 * 1024 * 1024 };

function windowsJson(script: string, failure: string, probe: string): unknown {
  const { file, args } = windowsCommand(script);
  const result = spawnSync(file, args, { encoding: "utf8", ...WINDOWS_LIMITS, windowsHide: true });
  if (result.error || result.status !== 0) throw processReadError(probe, failure, result);
  try { return JSON.parse(result.stdout); } catch { throw new ProcessTableError(failure); }
}

/** spawnSyncと同じ形の結果を返す非同期のspawn。timeoutはETIMEDOUT、出力の超過はENOBUFSで、どちらも子を止める。 */
function spawnAsync(file: string, args: string[], options: { env?: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }): Promise<SpawnSyncReturns<string>> {
  return new Promise(resolve => {
    let stdout = "", stderr = "", settled = false, error: NodeJS.ErrnoException | undefined;
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: options.env });
    const finish = (status: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ pid: child.pid ?? 0, output: [null, stdout, stderr], stdout, stderr, status, signal, ...(error ? { error } : {}) });
    };
    const stop = (code: string) => { error ??= Object.assign(new Error(code), { code }); child.kill(); };
    const timer = setTimeout(() => stop("ETIMEDOUT"), options.timeout);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; if (Buffer.byteLength(stdout) > options.maxBuffer) stop("ENOBUFS"); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; if (Buffer.byteLength(stderr) > options.maxBuffer) stop("ENOBUFS"); });
    child.once("error", spawnError => { error ??= spawnError; finish(null, null); });
    child.once("close", (status, signal) => finish(status, signal));
  });
}

function assertPids(pids: readonly number[]): number[] {
  const wanted = [...new Set(pids)];
  if (wanted.some(pid => !Number.isSafeInteger(pid) || pid < 0)) throw new ProcessTableError("The pid for the process query is invalid");
  return wanted;
}

// Windowsで1個のprocessを読む時は、WMI（Win32_Process）を使わない。WMIは絞っても1回に0.1〜0.3秒かかり、WMIの側のprocess
// （wmiprvse）のCPUを使う（process 1300個のWindowsで測った 2026-10-12）。.NETのprocessの読み（OpenProcessとGetProcessTimes）は
// 1個1.5ミリ秒で、WMIを起こさない。起動時刻は同じ値になる（WMIはマイクロ秒で切り捨てた値を返し、どちらも1ミリ秒で切り捨てて使う。
// 888個のprocessで食い違いは0だった）。権限が無くて読めないprocessだけ、WMIへ聞き直す。
const WINDOWS_STARTED = [
  "function Started($p) {",
  "  try { return $p.StartTime.ToUniversalTime().ToString('o') }",
  "  catch [InvalidOperationException] { return '' }",
  "  catch { $w = Get-CimInstance Win32_Process -Filter \"ProcessId=$($p.Id)\" -Property CreationDate; if ($null -eq $w) { return '' }",
  "    if ($null -eq $w.CreationDate) { return $null }; return $w.CreationDate.ToUniversalTime().ToString('o') }",
  "}",
].join("\n");

type IdentityRow = { pid: number; started_identity: string | null };

/** 開始時刻の読み取りの起動情報と、結果の解釈。同期版と非同期版が共有し、失敗の詳細（processReadError）が一致する。 */
function identityProbe(wanted: number[]): { file: string; args: string[]; env?: NodeJS.ProcessEnv; timeout: number; maxBuffer: number;
  parse(result: SpawnSyncReturns<string>): IdentityRow[] } {
  if (!isWin) {
    return { file: "/bin/ps", args: ["-o", "pid=,lstart=", "-p", wanted.join(",")], env: { ...process.env, LC_ALL: "C" }, timeout: 10000, maxBuffer: 1024 * 1024,
      parse(result) {
        // 該当するprocessが一つも無い時、psは何も出さずstatus 1で終わる。
        if (result.error || (result.status !== 0 && !(result.status === 1 && !result.stdout.trim()))) {
          throw processReadError("identity", "Cannot get the OS process list", result);
        }
        return result.stdout.split("\n").filter(line => line.trim()).map(line => {
          const match = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s*$/.exec(line);
          if (!match) throw new ProcessTableError("Cannot recognize the process list format");
          return { pid: Number(match[1]), started_identity: match[2].trim() };
        });
      } };
  }
  const { file, args } = windowsCommand([
    WINDOWS_STARTED,
    "$rows=@()",
    `foreach ($id in @(${wanted.join(",")})) {`,
    "  try { $p=[Diagnostics.Process]::GetProcessById($id) } catch [ArgumentException] { continue }",
    "  $started=Started $p",
    "  if ($started -eq '') { continue }",
    "  $rows += [ordered]@{ pid=[int]$id; started_identity=$started }",
    "}",
    "ConvertTo-Json -Compress -InputObject $rows",
  ].join("\n"));
  return { file, args, ...WINDOWS_LIMITS, parse(result) {
    const failure = "Cannot get the Windows process start time";
    if (result.error || result.status !== 0) throw processReadError("identity", failure, result);
    let rows: unknown;
    try { rows = JSON.parse(result.stdout); } catch { throw new ProcessTableError(failure); }
    if (!Array.isArray(rows)) throw new ProcessTableError("The Windows process reading is not an array");
    return rows.map(row => {
      if (!row || !Number.isSafeInteger(row.pid)) throw new ProcessTableError("A field of the Windows process reading is invalid");
      if (row.started_identity === null) return { pid: row.pid, started_identity: null };
      if (typeof row.started_identity !== "string" || !Number.isFinite(Date.parse(row.started_identity)))
        throw new ProcessTableError("A field of the Windows process reading is invalid");
      return { pid: row.pid, started_identity: new Date(row.started_identity).toISOString() };
    });
  } };
}

/**
 * 指定したpidだけの開始時刻。readRuntimeProcessesと同じ値を返し、process表に無いpidは返さない。全processの一覧を取らない。
 * 開始時刻を読めないprocess（別の権限のserviceなど）は、pidがprocess表にある印として `started_identity: null` で返す。
 */
export function readProcessIdentities(pids: readonly number[]): IdentityRow[] {
  // 居ないpidは、OSへ直接聞いて先に除く。全部居なければ、processを起こさない。
  // macOSのpsは、範囲の外のpidが1つ混ざると、居るprocessの分も出さずに誤りで終わる。
  const wanted = assertPids(pids).filter(processExists);
  if (wanted.length === 0) return [];
  const probe = identityProbe(wanted);
  return probe.parse(spawnSync(probe.file, probe.args, { encoding: "utf8", env: probe.env, timeout: probe.timeout, maxBuffer: probe.maxBuffer, windowsHide: true }));
}

/** readProcessIdentitiesの非同期版。利用側のイベントループを止めない。結果と失敗の詳細は同期版と同じ。 */
export async function readProcessIdentitiesAsync(pids: readonly number[]): Promise<IdentityRow[]> {
  const wanted = assertPids(pids).filter(processExists);
  if (wanted.length === 0) return [];
  const probe = identityProbe(wanted);
  return probe.parse(await spawnAsync(probe.file, probe.args, { env: probe.env, timeout: probe.timeout, maxBuffer: probe.maxBuffer }));
}

/** そのpidのprocessが、記録にある本人（pidと開始時刻の組）のまま居るか。居ないと分かっている時はprocessを起こさない。 */
export function processIsRunning(pid: number, startedIdentity: string): boolean {
  return processExists(pid) && readProcessIdentities([pid])[0]?.started_identity === startedIdentity;
}

/**
 * `pid` と、その先祖のprocess（近い順）。hookOwnerProcessへ渡す行を、全processの一覧を取らずに作る。
 * Windowsは.NETのprocessの読みで親をたどる（`command` は実行fileのpathで、引数は入らない）。読めない時と、ほかのOSは、
 * 今までどおり全processの一覧を返す。
 */
export function readProcessLineage(pid: number, depth = 8): RuntimeProcess[] {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(depth) || depth <= 0) throw new ProcessTableError("The pid for the process query is invalid");
  if (!isWin) return readPosixLineage(pid, depth);
  let rows: unknown;
  try {
    rows = windowsJson([
      "$rows=@(); $child=$null",
      `$id=${pid}`,
      `for ($i=0; $i -lt ${depth} -and $id -gt 0; $i++) {`,
      "  try { $p=Get-Process -Id $id; $started=$p.StartTime.ToUniversalTime() } catch { break }",
      // Windowsの親PIDは親の終了後も残り、別のprocessへ使い回される。子より後に始まったprocessは親でない。
      "  if ($null -ne $child -and $started -gt $child) { break }",
      "  $parent=0; try { if ($null -ne $p.Parent) { $parent=[int]$p.Parent.Id } } catch { }",
      "  $exe=''; try { $exe=[string]$p.Path } catch { }",
      "  if (-not $exe) { $exe=[string]$p.ProcessName }",
      "  $cpu=0.0; try { $cpu=[double]$p.TotalProcessorTime.TotalSeconds } catch { }",
      "  $rows += [ordered]@{ pid=[int]$p.Id; parent_pid=$parent; executable=$exe; started_identity=$started.ToString('o'); cpu_seconds=$cpu }",
      "  $child=$started; $id=$parent",
      "}",
      "ConvertTo-Json -Compress -InputObject $rows",
    ].join("\n"), "Cannot get the Windows process ancestors", "lineage");
  } catch { return readRuntimeProcesses(); }
  if (!Array.isArray(rows) || rows[0]?.pid !== pid) return readRuntimeProcesses();
  return rows.map(row => {
    if (!row || !Number.isSafeInteger(row.pid) || !Number.isSafeInteger(row.parent_pid) || typeof row.executable !== "string"
      || !Number.isFinite(row.cpu_seconds) || typeof row.started_identity !== "string" || !Number.isFinite(Date.parse(row.started_identity)))
      throw new ProcessTableError("A field of the Windows process reading is invalid");
    return {
      pid: row.pid, parent_pid: row.parent_pid, process_group_id: null, stopped: null, executable: row.executable,
      started_identity: new Date(row.started_identity).toISOString(), command: row.executable, cpu_seconds: row.cpu_seconds,
      argv_digest: createHash("sha256").update(row.executable).digest("hex"),
    };
  });
}

/**
 * POSIXで先祖を1個ずつたどる。全processの一覧（`ps -axww`、全commandを含む）は混んだMacで秒単位かかり、Claude CodeのPreToolUse
 * hookの15秒に食い込む（2026-10-31）。1個読むpsを最大depth回で済ませ、読めない時だけ全一覧へ戻す。
 */
function readPosixLineage(pid: number, depth: number): RuntimeProcess[] {
  const rows: RuntimeProcess[] = [];
  for (let id = pid; rows.length < depth && id > 0;) {
    const result = spawnSync("/bin/ps", ["-o", "pid=,ppid=,pgid=,stat=,lstart=,time=,command=", "-p", String(id)], {
      encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 10000, maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) break;
    let parsed: RuntimeProcess[];
    try { parsed = parsePosixProcessTable(result.stdout); } catch { break; }
    if (parsed.length !== 1 || parsed[0].pid !== id) break;
    rows.push(parsed[0]);
    id = parsed[0].parent_pid;
  }
  return rows.length > 0 && rows[0].pid === pid ? rows : readRuntimeProcesses();
}

export function readRuntimeProcesses(): RuntimeProcess[] {
  if (!isWin) {
    const result = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,time=,command="], {
      encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 10000, maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw processReadError("table", "Cannot get the OS process list", result);
    return parsePosixProcessTable(result.stdout);
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "@(Get-CimInstance Win32_Process | Where-Object { $null -ne $_.CreationDate -and $null -ne $_.CommandLine } | ForEach-Object {",
    "[ordered]@{ pid=[int]$_.ProcessId; parent_pid=[int]$_.ParentProcessId; executable=[string]$_.ExecutablePath; started_identity=$_.CreationDate.ToUniversalTime().ToString('o'); command=$_.CommandLine; cpu_seconds=([double]$_.KernelModeTime+[double]$_.UserModeTime)/10000000 }",
    "}) | ConvertTo-Json -Compress",
  ].join("\n");
  const result = spawnSync(resolveWindowsPowerShell7(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf8", timeout: 15000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  if (result.error || result.status !== 0) throw processReadError("table", "Cannot get the Windows native process list", result);
  let rows: unknown;
  try { rows = JSON.parse(result.stdout); } catch { throw new ProcessTableError("Cannot read the Windows process list JSON"); }
  if (!Array.isArray(rows)) throw new ProcessTableError("The Windows process list is not an array");
  return rows.map(row => {
    if (!row || !Number.isSafeInteger(row.pid) || !Number.isSafeInteger(row.parent_pid)
      || typeof row.command !== "string" || !Number.isFinite(row.cpu_seconds)
      || typeof row.started_identity !== "string" || !Number.isFinite(Date.parse(row.started_identity)))
      throw new ProcessTableError("A field of the Windows process list is invalid");
    const command = row.command.trim();
    return {
      pid: row.pid, parent_pid: row.parent_pid, process_group_id: null, stopped: null,
      executable: row.executable,
      started_identity: new Date(row.started_identity).toISOString(),
      command, cpu_seconds: row.cpu_seconds, argv_digest: createHash("sha256").update(command).digest("hex"),
    };
  });
}
