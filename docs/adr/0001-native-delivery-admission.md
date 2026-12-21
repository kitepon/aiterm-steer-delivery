# ADR 0001: Native delivery admission

Status: accepted. The product owns its execution generation and stop fence. This library creates no second graph, ID, delivery queue or resend.

`ProductProfile.delivery_admission = { required: true, run(effect, action) }` calls the product's admission immediately before the actual native effect. It passes only the existing delivery_ids, the stage (queue / dequeue / emit / wake), the vendor, the real endpoint and a minimal native_context. The callback must call `action` once and wait for its response. The library keeps the native receipt and never reports success when the action was not issued, was issued twice, escaped the callback, or the runner returned before the native response. `DELIVERY_ADMISSION_CONTRACT` declares the version and capabilities of this internal callback contract; it is not cryptographic authentication.

A refusal before the action has `outcome_unknown = false` and nothing was issued. A lost or unconfirmed native response has `outcome_unknown = true`.

## Effect ports by vendor

| Vendor | queue | dequeue | emit | wake | Not supported with required admission |
| --- | --- | --- | --- | --- | --- |
| Codex | `thread/queue/add` (after the initialize-style pre-queries) | the synchronous hook's `queue/delete` | the same hook's real stdout, including several existing deliveries at once; native_context carries session_id, turn_id and hook_event_name (PostToolUse / Stop) | the link opener (the wait for the queue check is outside the effect) | none |
| Claude | publishing `answer.json` | none | the real stderr output | the asyncRewake exit-2 signal (the hook also needs the resume port; a refusal or exception exits 1, never 2) | channels (`DELIVERY_ADMISSION_UNSUPPORTED`) |
| Cursor | `answer.json` publication (with a profile) | none | the background receiver's stdout and the single-root hook's stdout; native_context carries conversation_id and hook_event_name | none | several roots, channels |
| Antigravity | one-shot `answer.json`; channel inbox write | none | the hook's batch emit for a conversation (one admission covers every claimed text across the conversation's open channels); native_context carries conversation_id | `agy --conversation <id> -p` (one-shot and channel); a refused wake never starts agy and the admitted text stays queued | the background channel receiver (`receiveFromChannel` raises `DELIVERY_ADMISSION_UNSUPPORTED`) |

Antigravity rules:

- A channel emit refused with `outcome_unknown = false` restores every claimed text to `inbox/<original name>` (mode 0600) and removes its claim, so `channelDeliveryState` reads `queued` and the next hook retries. An emit with `outcome_unknown !== false` settles the claims as `unknown`.
- A one-shot wake refused with `outcome_unknown = false` fences the delivery directory (`claim.json` exclusive create), removes `answer.json` and writes `failed.json`, so no later hook delivers it. If `emitted.json` already exists the submit returns normally.
- Wake admission is coalesced like Codex's (`codex-wake.ts`): the sender that takes `antigravity-parent-hooks/waking/<conversation>.json` (exclusive create, taken before admission and before `agy` starts) asks `stage: "wake"` admission once and starts one `agy`; senders that find a live owner neither ask admission nor spawn. A refused or failed wake removes the owner's lock. The first PreInvocation / PostToolUse / Stop hook clears it, and a dead owner is reclaimed by rename. The one-shot and channel paths share the lock.
- Malformed hook input is a coded error (`ANTIGRAVITY_HOOK_INPUT_INVALID` / `CURSOR_HOOK_INPUT_INVALID`, `outcome_unknown = false`); no effect is attempted.

Claude hook details: `runtime.identity` and `parentAlive` exist for fixture injection and do not change the default native queries. Cursor's guarded hook requires `nativeEmit`, produces only the model-facing return, and never releases the lease first. A refused Cursor hook leaves a failed record, so the next receiver does not report `delivered_by_hook`.

A callback cannot be serialized into another process. A wake profile keeps `required = true` and drops `run`; a child process without a resolver refuses before the opener. The product builds a resolver for the same state/socket scope in every hook and receiver. A legacy profile that omits admission keeps the existing behavior, but a protected scope must not be handed back to such a profile without the product's coverage check.

Product-side items remain outside this library: connecting the public alias and consumers so new profile arguments are not dropped, evidence of the real native endpoint, generation and turn, per-process scope/participant checks, and real-CLI acceptance of final process exit and resume. Fake-vendor tests here are not a real four-CLI acceptance or a deployment.
