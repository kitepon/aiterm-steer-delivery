# Steer architecture

Steer delivers text from a product (an MCP server or CLI) to the AI conversation that called it. This page is the entry point; each diagram owns one role.

```mermaid
flowchart LR
 Consumer["Aiterm / Bridge / other consumer"] --> API["index.ts exports / cli.ts + ProductProfile (profile.ts)"]
 API --> Channels["channel.ts: storage + delivery + output"]
 API --> Receivers["codex / claude / cursor / antigravity receivers"]
 API --> Setup["hook-setup / codex-setup / codex-binary / aiterm-provider"]
 Hooks["hook-main.ts: runXxxHookMain entries"] --> Receivers
 Hooks --> Channels
 Receivers --> Effect["delivery-effect.ts: withDeliveryEffect (queue / dequeue / emit / wake)"]
 Channels --> Effect
 Channels --> Process["process.ts / windows.ts / setup-node.ts / executable-path.ts"]
 Receivers --> Process
 Setup --> Process
 Receivers --> Vendor["vendor queue / hook / output"]
 Setup --> Provider["Aiterm public CLI"]
 Effect --> Admission["product delivery_admission callback"]
```

- [channel](channel.md) / [diagram](channel.svg): storage, claims, waiting, output, and the Antigravity admission stages (queue, wake, batch emit with restore on refusal).
- [receivers diagram](steer-receivers.svg): the four vendor receivers, the hook entry points, delivery admission, and how uncertainty (`outcome_unknown`) is kept. A Codex App Server request that times out waits one more turn of the event loop and first reads an answer already in the pipe, so a blocked caller is not counted as an unresponsive peer.
- [setup / runtime / provider](steer-setup-runtime.md) / [diagram](steer-setup-runtime.svg): process identity, configuration, binary discovery, and the Aiterm provider.
- [process failure contract](process-diagnostics.md): what the process readers report when the OS cannot answer.
- [ADR 0001](../adr/0001-native-delivery-admission.md): the delivery admission contract and its per-vendor matrix.

## Source map

Every `src/*.ts` file belongs to exactly one role below.

| Role | Files |
| --- | --- |
| Public surface | `index.ts`, `cli.ts`, `profile.ts`, `errors.ts`, `files.ts` |
| Channels | `channel.ts` |
| Receivers | `codex-receiver.ts`, `codex-hooks.ts`, `codex-hook-state.ts`, `codex-hook.ts`, `codex-wake.ts`, `codex-wake-main.ts`, `claude-receiver.ts`, `claude-inbox.ts`, `cursor-receiver.ts`, `cursor-receive.ts`, `antigravity-receiver.ts` |
| Hook entries and admission | `hook-main.ts`, `delivery-effect.ts` |
| Setup and provider | `hook-setup.ts`, `codex-setup.ts`, `codex-binary.ts`, `aiterm-provider.ts` |
| Process runtime | `process.ts`, `windows.ts`, `setup-node.ts`, `executable-path.ts` (absolute-PATH executable lookup; never the current directory) |

## Boundaries

Aiterm is a consumer: it reaches Steer through the package exports and the `aiterm-steer-delivery` CLI, and Steer reaches Aiterm only through its public provider command (`aiterm-parent-delivery`; see the [Aiterm repository](https://github.com/kitepon/aiterm-mcp)). Bridge databases, reservations and receipts, and each host's updates, belong to the consumer.
