# Process reader public contract

[Owner diagram](steer-setup-runtime.svg) → [implementation](../../src/process.ts). A terminal native read failure raises `ProcessTableError` (code 2) whose message keeps the existing prefix and appends a safe JSON suffix. The public function signatures, export map, state and config are unaffected by the suffix.

| Entry | OS query | Success / absent / failure |
| --- | --- | --- |
| readRuntimeProcesses | POSIX `ps` full table / Windows PS7 CIM | Parses the table. A native refusal is a table failure; unparsable output keeps the existing parse error |
| readProcessIdentities | After an existence check: POSIX `ps` for the given PIDs / PS7 .NET, WMI where required | PID and start identity. An empty set or vanished PID is an empty array; an unreadable result is an identity failure. Status 1 with empty stdout still means absent |
| readProcessIdentitiesAsync | The same query through an async spawn (stdio ignore/pipe/pipe, windowsHide) with the same 10 s / 15 s timeouts and maxBuffer | The same rows and the same `ProcessTableError` JSON suffix as `readProcessIdentities` (shared parse; ETIMEDOUT and ENOBUFS map to the same codes). An empty set or vanished PID returns `[]` without spawning. Used by `submitClaudeParentAnswer` so a Windows probe does not block the event loop |
| readProcessLineage | POSIX ancestors up to a maximum depth / PS7 .NET | Ancestor rows. A failure at the first POSIX step or any Windows failure falls back to the full table; a later POSIX failure keeps the partial lineage. If only the fallback table fails, the error reports probe=table |

Internal callers: `channel.ts` (owner, waiter, claim), `claude-receiver.ts` (hook parent and delivery identity), `codex-hook-state.ts` (parent lineage, claim), `codex-hooks.ts` (own identity), `codex-setup.ts` (running process list). `index.ts` exports the three readers and their helpers for external consumers such as Aiterm and Bridge. The CLI returns the message as JSON, hooks write it to stderr, and Aiterm projects it into tool text. The numeric code 2 and consumer-side codes such as `CLI_FAILED` are separate contracts.

The suffix carries component=aiterm-steer-delivery, probe=table/identity/lineage, the allowlisted `error.code` (unknown codes become UNKNOWN, no error is null), native status and signal, and stdout_bytes/stderr_bytes. The exception never stores the native message or cause, free-form stderr/stdout, or command, argv or paths. An unobservable result is never rounded to success or death. The 10 s / 15 s timeouts, maxBuffer and the existing fallback, parse and success conditions are unchanged.

Tests: a direct fixture checks that an existing failure keeps its safe detail (unknown code, null output, UTF-8 byte counts, secret sentinel, absent PID, lineage fallback), and the existing channel, Claude and Codex tests cover the callers. A diagnostic suffix explains a failure; it does not prove recovery.
