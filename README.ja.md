# aiterm-steer-delivery

[![CI](https://github.com/kitepon/aiterm-steer-delivery/actions/workflows/ci.yml/badge.svg)](https://github.com/kitepon/aiterm-steer-delivery/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/aiterm-steer-delivery.svg)](https://www.npmjs.com/package/aiterm-steer-delivery)
[![node](https://img.shields.io/node/v/aiterm-steer-delivery)](https://nodejs.org)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**MCPサーバーから、そのツールを呼んだAIセッションへ話しかけられるようにするライブラリです。**

[English README](README.md)（英語版が正本です）

MCPサーバーは、ツールの呼び出しが返った後でも、**ツールを呼んだ親のAIセッション**へ文章を届けられます。

- 親が作業中なら、実行中のターンへ差し込みます。
- 親が手すきなら、同じ会話に新しいターンとして届きます。

対応する親は Codex、Claude Code、Cursor、Antigravity です。それ以外（Grok など）は、背景で動く受信プロセスで受け取ります。Linux、macOS、Windows で動きます。

## なぜ必要か

AIのセッションをいくつも同時に動かしていると、大事なことはセッションの間で起きます。サブエージェントが作業を終えたら親に知らせたいですし、あるセッションが共有の部屋に書いたら別のセッションに反応してほしいこともあります。ところがツールの呼び出しは一度返ったら終わりです。後から起きたことは、親がもう一度聞きに来ない限り届け先がありません。

後から出た文章を正しい会話へ届けるには、次の壁があります。

- **どの会話か。** 呼び出し元の会話の見分け方はクライアントごとに違い、hook からしか分からないものもあります。環境変数のセッションIDのように使えそうな値も、`/clear` で古くなります。
- **どう入れるか。** 公式の受け口はクライアントごとに別物です（キュー、非同期 hook、hook の出力、背景プロセス）。導入手順も失敗の仕方もそれぞれ違います。
- **OSごとの違い。** プロセスの見分け方、シェル、PowerShell の引用符、hook 入力の先頭に付く BOM、同じ端末に複数ある `CODEX_HOME` などです。

このパッケージは、[Aiterm](https://github.com/kitepon/aiterm-mcp) がサブエージェントの答えを親へ返すのに使っている配送の仕組みです。挙動を変えずに Aiterm から切り出したので、他の製品は会話の見分け、hook の登録、OSごとの対応を作るたびに書き直さずに済みます。

## 使っている製品

| 製品 | 届けているもの |
| --- | --- |
| [Aiterm](https://github.com/kitepon/aiterm-mcp) | サブエージェントの最終回答を、それを起動したセッションへ |
| [Peertable](https://github.com/kitepon/peertable) | ルームの発言と個別メッセージを、円卓の脇に座るオーナー自身のセッションへ |
| [gpt-connector](https://github.com/kitepon/gpt-connector) | ChatGPT の返答を、それを頼んだ Codex のスレッドへ |

## 仕組み

| 親 | 親の見分け方 | 文章の届き方 |
| --- | --- | --- |
| Codex | MCP 要求の `_meta.threadId` | 公式 App Server のキュー（`thread/queue/add`）。Steer を有効にすると、製品の同期 hook（`PostToolUse`／`Stop`）が実行中のターンへ取り込みます。無効なら公式キューが次のターンの切れ目で届けます。 |
| Claude Code | 製品の `PreToolUse` hook の記録と `_meta["claudecode/toolUseId"]` | `asyncRewake` hook が本文を stderr へ書いて exit 2 で終わり、セッションを起こします（作業中ならそのターンへ入ります）。 |
| Antigravity（CLI とデスクトップ） | 製品の `PostToolUse` hook が、MCP 呼び出し（eager でも lazy の `call_mcp_tool` でも、呼び出しの digest で照合）を `conversationId` に結び付けます | `PreInvocation` と `Stop` の hook が、保存した回答を会話へ差し込みます（`injectSteps` / `decision: "continue"`）。眠っている会話は `agy --conversation <id> -p` で起こします。 |
| Cursor（Desktop と CLI） | ツール結果に入れた ID を、製品の hook が実際の `conversation_id` に結び付けます | 作業中は次のツール返りの `additional_context`、手すきの時は背景の受信プロセス。 |
| その他（Grok など） | — | 背景の受信プロセス（`wait_process`）。 |

どの経路もクライアントの公式の仕組みを使います。端末へ文字を打ち込んだり、クライアントを改造したりはしません。

**届いたかどうか分からない送信は、自動で再送しません。** 親に届いたか確かめられない時は `outcome_unknown`（channel の状態では `unknown`）を返し、判断を呼び出し側に任せます。同じ文章が親に二度届く事故を避けるためです。

## 導入

```sh
npm install aiterm-steer-delivery
```

必要なもの:

- Node.js 18 以上。ESM のみです。実行時の依存は `zod` だけです。
- Codex の Steer（作業中のターンへの差し込み）は、Codex Desktop の同梱 CLI があればそれを使います（macOS・Windows・Linux）。無ければ通常の Codex CLI 0.154 以上を使います。
- Windows の Codex Steer の hook は PowerShell 7（`pwsh.exe`）で動きます。

## 使い方

### 1. 製品プロファイルを書く

製品ごとの違いは、1つのオブジェクトにまとめます。配送の仕組みはどの製品でも同じです。

```js
// profile.mjs
export const PROFILE = {
  id: "peertable", display_name: "Peertable",
  setup_command: "peertable parent connect", codex_steer_command: "peertable parent connect --target codex",
  mcp_server: "peertable_parent", dispatch_tools: ["parent_join", "parent_leave"],
  state_root: () => stateDir, config_root: () => configDir,
  hooks: { codex: "peertable-parent-codex-hook.mjs", claude: "peertable-parent-claude-hook.mjs", cursor: "peertable-parent-cursor-hook.mjs" },
  codex_client_name: "peertable_parent_delivery", codex_hook_schema: "peertable.codex-parent-hooks.v1",
  backup_suffix: ".peertable-backup",
  channels: { claude_expiry_notice: "..." }, // channel を使う製品だけ
};
```

| 項目 | 意味 |
| --- | --- |
| `id` | 製品ID。状態のスキーマ名や、自製品の hook の見分けに使います。 |
| `display_name` | エラー文に出す製品名。 |
| `setup_command`、`codex_steer_command` | 利用者が配送を設定する時に実行するコマンド。エラー文で案内します。 |
| `mcp_server` | 親に登録された MCP サーバー名。Claude Code の hook の matcher と、Cursor のツール名に使います。 |
| `dispatch_tools` | 親への配送を伴うツール。Claude Code の hook はこれらにだけ付きます。 |
| `state_root` | Claude Code と Cursor の配送記録を置く、利用者ごとの実行時の置き場。 |
| `config_root` | Codex の hook 設定と所有記録を置く、利用者ごとの永続設定の置き場。 |
| `hooks` | 製品の hook 入口ファイルの名前。自製品の hook の見分けに使うので、他の製品と重ならない名前にします。 |
| `codex_client_name`、`codex_hook_schema` | Codex App Server へ名乗るクライアント名と、Codex の hook 設定のスキーマ名。 |
| `backup_suffix` | 設定ファイルを書き換える前に残す控えの接尾辞。 |
| `channels` | 同じ会話へ何通も送る製品だけ設定します。`claude_expiry_notice` は、hook の期限（24時間）が近づいた時に Claude Code を起こして待機を張り直すための短い文です。 |

### 2. hook 入口ファイルを同梱する

hook 入口ファイルは製品の中に置きます。ファイル名で自製品の hook を見分けるので、製品同士が互いの hook を消すことはありません。中身は2行です。

```js
#!/usr/bin/env node
import { runClaudeHookMain } from "aiterm-steer-delivery";
import { PROFILE } from "./profile.mjs";
await runClaudeHookMain(PROFILE);
```

hook ファイルには `runCodexHookMain`、`runClaudeHookMain`、`runCursorHookMain`、`runAntigravityHookMain`（Antigravity、`hooks.antigravity` を設定した時）を使います。背景の受信には `runCursorReceiveMain`（1回の回答）か `runChannelReceiveMain`（channel）を使います。

Cursor の親は、1回の回答の受信 process を切り離して起こすので、親が終わった後も受信 process は残ります。受信 process は回答を引き取る前に、親がまだ出力を読んでいるかを確かめます。親が居なければ引き取らずに exit code 5 で終わり、送り主からは「配送済み」ではなく「まだ受け取られていない」と見えます。

### 3. hook を登録する

製品の setup コマンドで次を呼びます。

- Claude Code: `mergeClaudeParentHooks(PROFILE, settingsFile, { command: nodePath, script: hookPath })`
- Cursor: `mergeCursorParentHooks(PROFILE, hooksFile, { command: nodePath, script: hookPath })`
- Codex: `configureCodexSteer(PROFILE, "enable", { hook: hookPath })`

- Antigravity: `mergeAntigravityParentHooks(PROFILE, hooksFile, { command: nodePath, script: hookPath })`。`~/.gemini/config/hooks.json`（`antigravityHooksFile()` が path を返す）に `<製品id>-steer` の group を1つ管理します。プロファイルの `hooks.antigravity` を設定し、hook 入口ファイルから `runAntigravityHookMain(PROFILE)` を呼びます。

他の製品や利用者の hook とその順序は保ち、書き換える前にファイルの控えを残します。解除は `removeClaudeParentHooks`、`removeCursorParentHooks`、`removeAntigravityParentHooks`、`configureCodexSteer(PROFILE, "disable", …)` です。hook を入れる前から動いている Codex が残っていると、`configureCodexSteer` は `restart_required` を返します。 PowerShell の path は実体の表記に揃えるため、PATH の大文字小文字だけでは Codex hook を書き換えず、再起動を求めません。

Claude Code の hook は、`args` を使わず、shell を通す1行で書きます。

- POSIX: `exec '<node>' '<hook>'`。`exec` で `sh` を node に置き換え、Claude Code を hook の直接の親に保ちます。
- Windows: `& '<node>' '<hook>'; exit (Get-Variable LASTEXITCODE -ValueOnly)` と `shell: "powershell"`。こう書かないと、PowerShell が hook の終了 code 2 を 1 に変えます。`asyncRewake` は 2 で親を起こします。

Grok も `~/.claude/settings.json` の hook を動かしますが、`args` を落として `command` だけを動かします。0.1 系が書いていた `command` + `args` の形では、Grok は node だけを起こし、node が hook の入力を script として読んで、`Stop` のたびに失敗していました。`runClaudeHookMain` は、Grok から起こされた時は何もせずに 0 で終わります（Grok だけが入力に入れる `hookEventName` で見分けます）。Grok の親は hook ではなく、背景の受信プロセスで受け取るためです。

`mergeClaudeParentHooks` は、製品の 0.1 系の登録を新しい形へ置き換えます。`removeClaudeParentHooks` は両方の形を取り除きます。設定ファイルを書き換えずに登録を確かめる時は、`claudeParentHooksRegistered(PROFILE, document)` と `claudeParentHookScripts(PROFILE, document)`（登録が指している hook ファイルの path）を使い、`args` を自分で読まないでください。0.1 系へ戻す時は、先に 0.2 系の `removeClaudeParentHooks` を呼んでください。0.1 系は新しい形の登録を自分の物と数えず、もう1組を足します。

### 4. 届ける

MCPを呼んだ親への届け方は2つあります。

**1回の依頼に1つの答え**（Aiterm の使い方）: MCP 要求から親を見分け、配送IDを結び付け、確定した本文を一度だけ送ります。

```js
import * as steer from "aiterm-steer-delivery";

const parent = steer.codexParentFromRequest(clientName, request.params._meta);
await steer.verifyCodexParent(PROFILE, parent);
const { queued_submission_id } = await steer.submitCodexParentAnswer(PROFILE, parent, deliveryId, text);
```

Codex への送信が失敗した時、本文が公式キューに入っていないと言える失敗（`outcome_unknown` が false。受け口が断った時、キューへ頼む前に止まった時）は、同じ配送IDでもう一度送れます。片付け済み（archived）の会話は Codex が `CODEX_RECEIVER_REJECTED` で断るので、`codex unarchive` で戻した後に同じ配送IDで送り直せます。受け付けた後と、受け付けたか分からない失敗（`outcome_unknown` が true）の後は、hook が有効な製品では、所有記録（`pending/<配送ID>.json`）が在る間、同じ配送IDを `CODEX_DELIVERY_DUPLICATE` で断り、何も送りません。配送IDは本文ごとに決め、別の本文で使い回しません。

Claude Code は `claudeParentFromRequest`／`bindClaudeParentDelivery`／`submitClaudeParentAnswer`、Cursor は `cursorParentFromRequest`／`prepareCursorDelivery`／`submitCursorParentAnswer` で同じ流れになります。各 `…ParentFromRequest` は呼び出し元が別のクライアントなら `null` を返すので、順に試せます。Cursor では、hook が会話に結び付けられるよう、ツール結果に配送IDを入れます。`structuredContent` には `parent_delivery: { delivery_id }`、本文には `delivery_id=<uuid>` の行を書きます。

Claude Code は、ツールの返りが誤り（`isError`）の時に `PostToolUse` の hook を走らせません。誤りで返す時は、返す前に `discardClaudeHookRequest(clientName, request.params._meta, claudeHookRoot(PROFILE))` を呼び、その呼び出しの置き場を消します。配送を結んだ置き場は消しません。呼ばなくても、残った置き場は1日後に次の依頼の hook が消します。

**Codex の親へ、製品の hook を登録せずに届ける**（Aiterm の親配送へ頼む）:

Aiterm（0.56.0 以上）を導入済みの端末では、製品は Codex 用の hook を持たずに、確定した本文を Aiterm へ渡せます。Aiterm が登録した hook と公式キューで届きます。製品は Aiterm の置き場のファイルを書きません。

```js
const parent = steer.codexParentFromRequest(clientName, request.params._meta);
const { steer: mode } = await steer.verifyCodexParentViaAiterm(parent);   // "enabled" | "disabled"
await steer.submitCodexParentAnswerViaAiterm(parent, randomUUID(), text);  // 配送IDは本文ごとに新しいUUID
await steer.codexDeliveryDetailViaAiterm(parent, deliveryId);              // { state, hook, turn_id, queued }
```

- 3つを分けて返します。`verify` の `steer` は設定の話です（`enabled` = Aiterm の hook が登録・承認済みで、親が hook の導入後に起きている。`disabled` = 公式キューだけで、ターンが終わってから届く）。`submit` の返りは公式キューの受付です。実際に届いたかは `codexDeliveryDetailViaAiterm` で読みます（`hook: "emitted"` と `turn_id` = Aiterm の hook がそのターンへ本文を入れた。`queued` = 今も公式キューに残っているか）。
- 失敗は今までどおり `CodexDeliveryError` です（`delivery_code`・`outcome_unknown`）。Aiterm が返した理由をそのまま写します。Aiterm の命令が見つからない・古い・返りを読めない時は `AITERM_PROVIDER_UNAVAILABLE` で、ほかの届け方へは切り替えません。同じ配送IDをもう一度渡すと `PARENT_DELIVERY_DUPLICATE` で断ります。
- Aiterm の命令（`aiterm-parent-delivery`）は、引数 `cli`・環境変数 `AITERM_PARENT_DELIVERY_CLI`、`aiterm-setup` が残す `~/.config/aiterm-mcp/delivery-provider.json`、`PATH` の順に探します。`findAitermDeliveryProvider()` で見つかった場所を確かめられます。
- 製品が前に登録した Codex の hook は、`configureCodexSteer(PROFILE, "disable", { hook })` で外します。後ろにある他の hook の承認は新しい位置へ写します。

Antigravityも同じ形です。`antigravityParentFromRequest` が呼び手を見分け、`prepareAntigravityDelivery` が呼び出しの digest で配送IDをMCP呼び出しに結び（eager と lazy の `call_mcp_tool` を同じ形に正規化します）、`submitAntigravityParentAnswer` が回答を保存します。回答は次の `PreInvocation` か `Stop` で hook が会話へ差し込みます。眠っている会話は `agy --conversation <id> -p` で起こします。channel も使え、`openChannel` / `sendToChannel` は `kind: "antigravity"` の親を受け取ります。

#### 眠っているCodex会話

Codex は、動いている Codex プロセスが読み込んだ会話でしかキューの文を始めません。Codex アプリは、誰も見ていない会話を 60 秒後に手放し（`thread_unload_delay_secs`）、開き直されるまでキューを見ません。何もしないと、その会話へ送った返信は人が開くまで待ちます。

そこで `submitCodexParentAnswer` は、キューが本文を受け付けた後に、別プロセスで小さな見張りを起こします。約 15 秒後に見張りがキューを見直します。

- 本文が消えている: 会話が読み込まれて取った（または hook が実行中のターンへ差し込んだ）ので、何もしません。
- 本文がまだキューにあり、会話がアプリの物（`source` が `vscode`）で、最後のターンが正常に終わっている（まだターンが無い場合を含む）: OS に `codex://threads/<id>` を開かせます。アプリが会話を読み込み、公式キューがターンを始めます。アプリの窓がその会話へ切り替わります（macOS ではアプリを前面へ出しません）。
- 会話がターンの途中、最後のターンが中断された（人が止めた、または別の道具が作業を移した）、またはアプリの会話ではない（CLI のセッション）: 見張りは何もしません。中断された会話のキューは、人が次の発言を送るまで Codex 自身が保留します。

結果は `<config_root>/codex-parent-hooks/wake/<配送ID>.json` に 3 日間保存され、`readCodexWakeResult(PROFILE, deliveryId)` で読めます。値は `delivered`、`running`、`interrupted`、`not_app_thread`、`unknown_state`、`no_opener`、`open_failed`、`woken`、`opened_still_queued` です。`submitCodexParentAnswer` が返す受付は見張りに依存しません。

見張りは macOS と Windows で動きます。Windows では対話セッションからだけリンクを開きます（サービスや SSH から開いたリンクはデスクトップのアプリへ届かず、結果は `no_opener` です）。Linux ではまだ何も起こしません。Linux のアプリへ同じリンクを開かせても、試験では会話が読み込まれなかったため、眠っている会話への返信は開かれるまで待ちます。サーバーとコンテナでも何も起こしません。`AITERM_STEER_CODEX_WAKE=0` で止められます。自分のプロセスから今すぐ確かめて起こす時は `wakeCodexParentIfAsleep(PROFILE, parent, deliveryId, { delay_ms: 0 })` を呼びます。

**同じ会話へ何通も送る**（channel。例: Peertable がルームの発言を親へ届ける）:

```js
const channel = steer.openChannel(PROFILE, parent);          // parent は要求から得たもの。背景受信だけなら null
await steer.sendToChannel(PROFILE, channel.channel_id, randomUUID(), text);
steer.channelDeliveryState(PROFILE, channel.channel_id, id); // queued | sending | emitted | unknown | withdrawn
```

Claude Code は `Stop` のたびに待機を張り直し、`SessionStart` でも張ります。待機は hook を動かした Claude Code プロセスの物で、そのプロセスが生きている間は待ち続け、その会話（`session_id`）の開いている channel を、以前のプロセスが開いた物も含めて全て届けます。そのため Claude Code が再起動して同じ会話を新しいプロセスで再開すると、止まっている間に届いた文が、ターンを走らせる前から再開した会話を起こします。（0.4.1 以前が書いた登録には `SessionStart` hook がありません。動きますが、再開した会話が受け取り始めるのは最初のターンの終わりです。hook を足すには setup をもう一度実行してください。）Cursor はツール結果に入れた `steer.channelMarker(channel)` で channel を会話に結び付けます。手すきの Cursor／Grok の親は `steer.channelReceiveProcess(...)` を背景で動かし、結果に付く `next_wait_process` で受信を張り直します。`withdrawFromChannel` はまだどの受け口も取っていない本文を取り下げるので、新しい channel で送り直せます。`closeChannel` で channel を閉じ、探すための索引も外します。閉じた channel は、読み残しが無ければ閉じて24時間後に消えます。unknown や sending の claim が残る channel は、その記録を7日間残します。開いている channel は消えません。消えた後の `channelDeliveryState` は `null` を返します。channel の背景受信（`runChannelReceiveMain`）は、本文を引き取る前に読み手が居るかを確かめます。居なければ何も出さず、本文は `queued` のまま、exit code 5 で終わります。

marker と受信コマンドは、`structuredContent` だけでなくツール結果の**本文**にも書いてください。Cursor CLI のモデルは structured content を読みません。`steer.waitProcessCommandLine(steer.channelReceiveProcess(script, channel.channel_id))` で、受信コマンドをシェルの1行にできます（POSIX sh、Windows では PowerShell）。

### 新しいClaude会話へ送る

`sendClaudeInbox(target, text, options)` はClaude Codeの[会話のinbox](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket)へuserメッセージを1通送ります。宛先の`SessionStart` hookで`CLAUDE_CODE_MESSAGING_SOCKET`と`CLAUDE_CODE_MESSAGING_TOKEN`を取得します。その会話がMCPを呼ぶ前にも使え、`ProductProfile`や`ClaudeParent`は要りません。

```js
import { sendClaudeInbox } from "aiterm-steer-delivery";

const text = "作業を続けて";
const result = await sendClaudeInbox({ socket_path, token }, text, {
  timeout_ms: 30_000,
  // UserPromptSubmitの受領記録を観測する処理は、利用製品が用意します。
  confirm_acceptance: signal => productReceipts.waitForPrompt({ session_id, text, signal }),
});
```

宛先はhookから得て、PIDから推測しません。Windowsではtokenが必須で、POSIXでも渡したtokenは先頭のauth行で送ります。tokenは非公開で扱います。`confirm_acceptance`は接続前に開始します。受領票の事前登録が必要なら呼出前に済ませ、対象sessionと今回の文を照合します。古い記録や時刻の変化だけでは確認しません。終了時は`AbortSignal`で観測を取り消します。`false`は未確認を意味します。

raw投稿には同じ接続上の受付票がありません。`accepted`はUserPromptSubmitなどの受領観測が一致した時だけ返し、作業の完了までは示しません。`not_sent`はメッセージの書き込みを試みていない場合です。書き込みを試みた後の失敗や確認不能は`unknown`と`outcome_unknown:true`を返します。観測処理を渡さなければ、書き込みが成功しても`unknown`です。自動再送はしません。Claudeの受信制御はそのまま適用されます。結果は`status`・`reason`・`outcome_unknown`だけで、token・本文・宛先を含めません。

## エラーと配送の状態

配送のエラーは `SteerDeliveryError`（`CodexDeliveryError`、`ClaudeDeliveryError`、`CursorDeliveryError`、`AntigravityDeliveryError`、`ChannelError`、`DeliveryAdmissionError`）で、次を持ちます。

- `delivery_code`: 理由を表す決まった文字列。例: `CLAUDE_PARENT_HOOK_UNAVAILABLE`、`CHANNEL_CLOSED`
- `outcome_unknown`: 親に届いたかどうか分からない時に `true`。自動で再送しないでください。

setup の失敗は `SetupError` で、その `code` が製品の setup 結果の `reason_code` になります。

channel の配送状態:

| 状態 | 意味 |
| --- | --- |
| `queued` | channel の受信箱に保存済みで、まだどの受け口も取っていません。 |
| `sending` | 受け口が取り、出力しているところです。 |
| `emitted` | 親へ出力しました。 |
| `unknown` | 受け口が取った後に止まりました。親に届いたかどうか分かりません。 |
| `withdrawn` | 受け口が取る前に `withdrawFromChannel` で取り下げました。 |

channel は、同じ配送IDを1回だけ受け付けます。同じ channel へ同じ配送IDでもう一度送ると、前の本文がどの状態でも（`queued` の間も）`CHANNEL_DELIVERY_DUPLICATE` で断ります。本文は足されません。前の本文がどこにあるかは `channelDeliveryState` で読めます。

Codex の channel では、`sendToChannel` が公式キューの `queued_submission_id` とともに `submitted` を返し、`channelDeliveryState` は `null` を返します。

既知の制限: `agent_id` を持つ Claude Code の会話（`--agent` で起動したもの、ネイティブのサブエージェント）は、親として対応していません。

## Node 以外の製品

`aiterm-steer-delivery --help` で使い方を表示します。未知・綴り違いの option、不正な UUID や `--meta` の JSON、読めないプロファイル・本文ファイルは、無視されず `CLI_USAGE`（exit 1）で失敗します。プロファイルのファイルは `ProductProfile` と同じ項目（`hooks.antigravity`、`channels`、`delivery_admission` を含む）を受け付けます。

`aiterm-steer-delivery --profile <profile.json> codex <parent|verify|submit|state|wake|setup>` は、結果を1行の JSON で出します。JSON のプロファイルでは `state_root` と `config_root` を絶対パスで書きます。`codex setup enable` は、パッケージ同梱の Codex hook 入口をそのプロファイル用に登録します。

```sh
aiterm-steer-delivery --profile profile.json codex parent --client <name> --meta <json>
aiterm-steer-delivery --profile profile.json codex verify --thread <uuid> [--codex-home <dir>]
aiterm-steer-delivery --profile profile.json codex submit --thread <uuid> --delivery <uuid> --text-file <file|-> [--codex-home <dir>]
aiterm-steer-delivery --profile profile.json codex state  --thread <uuid> --delivery <uuid> [--codex-home <dir>]
aiterm-steer-delivery --profile profile.json codex wake   --thread <uuid> --delivery <uuid> [--delay-ms <n>] [--codex-home <dir>]
aiterm-steer-delivery --profile profile.json codex setup  <enable|disable|status>
```

`codex submit` は、上の「眠っているCodex会話」の見張りを起こし、キューが本文を受け付けた時点で戻ります。見張りが結果を保存すると、`codex state` は `wake` も返します。`codex wake` は今すぐ確かめて起こします。

成功は `{"ok":true,...}`、失敗は `{"ok":false,"code":...,"message":...,"outcome_unknown":...}` で、exit code は 1 です。

## 開発

```sh
npm ci
npm run build && npm test   # tsc でビルド。npm test は testgate の差分実行（TESTGATE_FULL=1 か --full で全件）
```

CI は Ubuntu、macOS、Windows で試験します。`v<version>` のタグを push すると、provenance 付きで npm に公開されます。変更の記録は [CHANGELOG.md](CHANGELOG.md) にあります。

## ライセンス

[MIT](LICENSE)

## アーキテクチャ

[アーキテクチャの概要、ソースの対応表、製品の境界](docs/architecture/README.md)。
