import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as api from '../dist/index.js';

function fresh(t) {
  const root = mkdtempSync(join(tmpdir(), 'steer-antigravity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeProfile(root, overrides = {}) {
  return {
    id: 'call-bridge',
    display_name: 'call-bridge',
    setup_command: 'call-bridge-setup',
    codex_steer_command: 'call-bridge-setup --codex-steer enable',
    mcp_server: 'call-bridge',
    dispatch_tools: ['call_open', 'call_send'],
    state_root: () => join(root, 'state'),
    config_root: () => join(root, 'config'),
    hooks: {
      codex: 'call-bridge-codex-hook.mjs',
      claude: 'call-bridge-claude-hook.mjs',
      cursor: 'call-bridge-cursor-hook.mjs',
      antigravity: 'call-bridge-antigravity-hook.mjs',
    },
    codex_client_name: 'call_bridge',
    codex_hook_schema: 'call-bridge.codex-parent-hooks.v1',
    backup_suffix: '.call-bridge-backup',
    channels: {},
    ...overrides,
  };
}


test('isAntigravityMcpClient は Antigravity の client 名だけを判定する', () => {
  assert.equal(api.isAntigravityMcpClient('antigravity'), true);
  assert.equal(api.isAntigravityMcpClient('Antigravity'), true);
  assert.equal(api.isAntigravityMcpClient('antigravity-cli'), true);
  assert.equal(api.isAntigravityMcpClient('Antigravity 2.0'), true);
  assert.equal(api.isAntigravityMcpClient('claude-code'), false);
  assert.equal(api.isAntigravityMcpClient('cursor-vscode'), false);
  assert.equal(api.isAntigravityMcpClient(undefined), false);
});


test('mergeAntigravityParentHooks は他のgroupを壊さずに3つのhookを登録・検証・解除できる', t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hooksFile = join(root, 'gemini', 'hooks.json');
  mkdirSync(join(root, 'gemini'), { recursive: true });
  writeFileSync(hooksFile, JSON.stringify({
    'aiterm-native': { SessionStart: [{ type: 'command', command: '/opt/node /aiterm/antigravity-hook.js SessionStart', timeout: 10 }] },
  }, null, 2) + '\n');
  const runtime = { command: process.execPath, script: '/opt/call-bridge/call-bridge-antigravity-hook.mjs' };

  assert.equal(api.mergeAntigravityParentHooks(p, hooksFile, runtime), 'configured');
  assert.equal(api.mergeAntigravityParentHooks(p, hooksFile, runtime), 'unchanged');
  const doc = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.ok(doc['aiterm-native'], '既存の aiterm-native group を保持');
  const group = doc['call-bridge-steer'];
  assert.ok(Array.isArray(group.PostToolUse[0].hooks), 'PostToolUse は matcher 付きの入れ子');
  assert.equal(group.PreInvocation[0].type, 'command', 'PreInvocation は直に並べる');
  assert.equal(group.Stop[0].type, 'command', 'Stop は直に並べる');
  assert.equal(api.antigravityParentHooksRegistered(p, doc), true);

  const partial = { ...doc, 'call-bridge-steer': { PostToolUse: group.PostToolUse } };
  assert.equal(api.antigravityParentHooksRegistered(p, partial), false, 'PreInvocation / Stop が欠けたら未登録');

  assert.deepEqual(api.antigravityParentFromRequest(p, 'antigravity', { hooksFile }), { kind: 'antigravity', hook_root: api.antigravityHookRoot(p) });
  assert.equal(api.removeAntigravityParentHooks(p, hooksFile), 'removed');
  assert.equal(api.removeAntigravityParentHooks(p, hooksFile), 'unchanged');
  const after = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.ok(after['aiterm-native']);
  assert.equal(after['call-bridge-steer'], undefined);
});

test('extractAntigravityToolCall と antigravityCallDigest は eager / lazy (call_mcp_tool) の両方を正規化して突き合わせる', t => {
  const p = makeProfile(fresh(t));
  const eager = api.extractAntigravityToolCall(p, {
    toolCall: { id: 'toolu_1', name: 'mcp_call-bridge_call_open', args: { b: 2, a: 1 } },
  });
  const lazy = api.extractAntigravityToolCall(p, {
    toolCall: {
      id: 'toolu_2',
      name: 'call_mcp_tool',
      args: { ServerName: 'call-bridge', ToolName: 'call_open', Arguments: { a: 1, b: 2 } },
    },
  });
  assert.deepEqual(eager, { request_id: 'toolu_1', tool_name: 'call_open', args: { b: 2, a: 1 } });
  assert.deepEqual(lazy, { request_id: 'toolu_2', tool_name: 'call_open', args: { a: 1, b: 2 } });
  assert.equal(api.antigravityCallDigest(eager.tool_name, eager.args), api.antigravityCallDigest(lazy.tool_name, lazy.args));

  // 別MCPサーバーの call_mcp_tool は拾わない
  assert.equal(api.extractAntigravityToolCall(p, {
    toolCall: { id: 'toolu_3', name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'call_open', Arguments: {} } },
  }), null);
});


const postToolUse = (convId, args, id = 'toolu_1') => JSON.stringify({
  hookEventName: 'PostToolUse',
  conversationId: convId,
  toolCall: { id, name: 'call_mcp_tool', args: { ServerName: 'call-bridge', ToolName: 'call_open', Arguments: args } },
});
const event = (name, convId, extra = {}) => JSON.stringify({ hookEventName: name, conversationId: convId, ...extra });

test('単発配送(turn中): PostToolUseで結び、PreInvocationが回答を一度だけ差し込み、起こさない', async t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hookRoot = api.antigravityHookRoot(p);
  const parent = { kind: 'antigravity', hook_root: hookRoot };
  const deliveryId = randomUUID();
  const convId = randomUUID();
  api.prepareAntigravityDelivery(parent, deliveryId, { tool_name: 'call_open', args: { recipient: 'bot-1', body: 'hi' } });

  assert.deepEqual(await api.handleAntigravityHook(p, postToolUse(convId, { body: 'hi', recipient: 'bot-1' }), hookRoot), {});
  assert.equal(api.antigravityConversationActive(hookRoot, convId), true);

  let woken = 0;
  const submitted = api.submitAntigravityParentAnswer(parent, deliveryId, '返答です', 5_000, p, { wake: async () => { woken += 1; }, pollMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 40));
  const out = await api.handleAntigravityHook(p, event('PreInvocation', convId), hookRoot);
  assert.deepEqual(out, { injectSteps: [{ systemMessage: { systemMessage: '返答です' } }] });
  assert.deepEqual(await submitted, { queued_submission_id: null });
  assert.equal(woken, 0);
  assert.deepEqual(await api.handleAntigravityHook(p, event('PreInvocation', convId), hookRoot), {}, '2回目は差し込まない');
});

test('単発配送(眠っている会話): 回答を置くと一度だけ起こし、起きた最初のPreInvocationが差し込む', async t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hookRoot = api.antigravityHookRoot(p);
  const convId = randomUUID();
  const parent = { kind: 'antigravity', hook_root: hookRoot, conversation_id: convId };
  const deliveryId = randomUUID();
  api.prepareAntigravityDelivery(parent, deliveryId);

  const wakes = [];
  const submitted = api.submitAntigravityParentAnswer(parent, deliveryId, '起きて', 5_000, p, { wake: async conv => { wakes.push(conv); }, pollMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(wakes, [convId]);
  await api.handleAntigravityHook(p, event('PreInvocation', convId), hookRoot);
  await submitted;
  assert.deepEqual(wakes, [convId], '起こすのは一度だけ');
});

test('Stop: 普通の終わりで届いた回答があればcontinueで続け、USER_CANCELED等では取らず、何も無ければ会話を眠った状態にする', async t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hookRoot = api.antigravityHookRoot(p);
  const convId = randomUUID();
  const parent = { kind: 'antigravity', hook_root: hookRoot, conversation_id: convId };
  const deliveryId = randomUUID();
  api.prepareAntigravityDelivery(parent, deliveryId);
  const submitted = api.submitAntigravityParentAnswer(parent, deliveryId, '終わる前に', 5_000, p, { wake: async () => {}, pollMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.deepEqual(await api.handleAntigravityHook(p, event('Stop', convId, { terminationReason: 'USER_CANCELED' }), hookRoot), {});
  assert.equal(existsSync(join(hookRoot, 'deliveries', deliveryId, 'emitted.json')), false, '中断では取らない');
  assert.deepEqual(
    await api.handleAntigravityHook(p, event('Stop', convId, { terminationReason: 'NO_TOOL_CALL' }), hookRoot),
    { decision: 'continue', reason: '終わる前に' },
  );
  await submitted;
  assert.equal(api.antigravityConversationActive(hookRoot, convId), true, 'continue中はturnの途中');
  assert.deepEqual(await api.handleAntigravityHook(p, event('Stop', convId, { terminationReason: 'NO_TOOL_CALL' }), hookRoot), {});
  assert.equal(api.antigravityConversationActive(hookRoot, convId), false);
});

test('wakeAntigravityConversation は agy --conversation <id> -p を起動し、agyが無ければ outcome_unknown=false で断る', async t => {
  const root = fresh(t);
  const convId = randomUUID();
  const out = join(root, 'argv.txt');
  const fake = join(root, 'agy');
  // 偽のagyはshell scriptなので、直接起動できないWindowsでは引数の確認を飛ばす（agy無しの確認は全OSで行う）。
  if (process.platform !== 'win32') {
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${out}'\n`);
  chmodSync(fake, 0o755);
  await api.wakeAntigravityConversation(convId, { command: fake });
  for (let i = 0; i < 100 && !existsSync(out); i += 1) await new Promise(resolve => setTimeout(resolve, 20));
  const argv = readFileSync(out, 'utf8').trim().split('\n');
  assert.deepEqual(argv.slice(0, 3), ['--conversation', convId, '-p']);
  }

  await assert.rejects(api.wakeAntigravityConversation(convId, { command: join(root, 'missing-agy') }), error =>
    error.delivery_code === 'ANTIGRAVITY_CLI_UNAVAILABLE' && error.outcome_unknown === false);
});

test('delivery_admission (required: true) が queue と emit の両作用口を通る', async t => {
  const root = fresh(t);
  const seen = [];
  const p = makeProfile(root, {
    delivery_admission: {
      required: true,
      async run(effect, action) {
        seen.push({ vendor: effect.vendor, stage: effect.stage, ids: effect.delivery_ids });
        return await action();
      },
    },
  });
  const hookRoot = api.antigravityHookRoot(p);
  const convId = randomUUID();
  const parent = { kind: 'antigravity', hook_root: hookRoot, conversation_id: convId };
  const deliveryId = randomUUID();
  api.prepareAntigravityDelivery(parent, deliveryId);
  const submitted = api.submitAntigravityParentAnswer(parent, deliveryId, '本文', 5_000, p, { wake: async () => {}, pollMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 30));
  await api.handleAntigravityHook(p, event('PreInvocation', convId), hookRoot);
  await submitted;

  assert.deepEqual(seen, [
    { vendor: 'antigravity', stage: 'queue', ids: [deliveryId] },
    { vendor: 'antigravity', stage: 'wake', ids: [deliveryId] },
    { vendor: 'antigravity', stage: 'emit', ids: [deliveryId] },
  ]);
});

test('channel: antigravity channel をPostToolUseで結び、PreInvocationが順序通りに差し込み、眠っていれば送信で起こす', async t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hookRoot = api.antigravityHookRoot(p);
  const convId = randomUUID();
  const savedPath = process.env.PATH;
  process.env.PATH = ''; // 起こす試みが本物のagyを起動しないように（失敗しても本文は残る）
  t.after(() => { process.env.PATH = savedPath; });
  const options = {
    bindChannel: (conv, toolName, d, reqId) => api.bindAntigravityChannel(p, conv, toolName, d, reqId),
    takeChannelTexts: conv => api.takeAntigravityChannelTexts(p, conv),
  };
  const channel = api.openChannel(p, { kind: 'antigravity', tool_name: 'call_open', args_digest: api.antigravityCallDigest('call_open', { to: 'tronie' }) });
  const d1 = randomUUID();
  const d2 = randomUUID();
  await api.sendToChannel(p, channel.channel_id, d1, '1通目');
  assert.equal(api.channelDeliveryState(p, channel.channel_id, d1), 'queued');

  assert.deepEqual(await api.handleAntigravityHook(p, event('PreInvocation', convId), hookRoot, options), {}, '未結合のうちは差し込まない');
  await api.handleAntigravityHook(p, postToolUse(convId, { to: 'tronie' }, 'toolu_ch_1'), hookRoot, options);
  await api.sendToChannel(p, channel.channel_id, d2, '2通目');
  assert.deepEqual(
    await api.handleAntigravityHook(p, event('PreInvocation', convId), hookRoot, options),
    { injectSteps: [{ systemMessage: { systemMessage: '1通目' } }, { systemMessage: { systemMessage: '2通目' } }] },
  );
  assert.equal(api.channelDeliveryState(p, channel.channel_id, d1), 'emitted');
  assert.equal(api.channelDeliveryState(p, channel.channel_id, d2), 'emitted');
  assert.deepEqual(await api.handleAntigravityHook(p, event('PreInvocation', convId), hookRoot, options), {});
});

test('resolveAntigravityCli は明示 → PATH → ~/.local/bin の順で解決し、Windowsの.exe/.cmdも拾う', t => {
  const root = fresh(t);
  assert.equal(api.resolveAntigravityCli({ command: '/custom/agy', home: root, envPath: '' }), '/custom/agy');
  const localBin = join(root, '.local', 'bin');
  mkdirSync(localBin, { recursive: true });
  writeFileSync(join(localBin, 'agy'), '');
  assert.equal(api.resolveAntigravityCli({ home: root, platform: 'darwin', envPath: '' }), join(localBin, 'agy'));
  writeFileSync(join(localBin, 'agy.exe'), '');
  assert.equal(api.resolveAntigravityCli({ home: root, platform: 'win32', envPath: '' }), join(localBin, 'agy.exe'));
  const pathDir = join(root, 'path-bin');
  mkdirSync(pathDir, { recursive: true });
  // The host's own platform: a darwin lookup splits PATH on ':' and rejects a Windows 'C:\\...' directory.
  const hostAgy = join(pathDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  writeFileSync(hostAgy, '');
  assert.equal(api.resolveAntigravityCli({ home: root, platform: process.platform, envPath: pathDir }), hostAgy);
});

test('sweepAntigravityPending は期限切れの未結合 pending.json だけを掃除し、結合済みや新しい依頼は残す', t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hookRoot = api.antigravityHookRoot(p);
  const oldUnbound = randomUUID();
  const bound = randomUUID();
  const freshUnbound = randomUUID();

  api.prepareAntigravityDelivery({ kind: 'antigravity', hook_root: hookRoot }, oldUnbound, { tool_name: 'call_open', args: {} });
  api.prepareAntigravityDelivery({ kind: 'antigravity', hook_root: hookRoot, conversation_id: randomUUID() }, bound);
  api.prepareAntigravityDelivery({ kind: 'antigravity', hook_root: hookRoot }, freshUnbound, { tool_name: 'call_open', args: { x: 1 } });

  const future = Date.now() + 25 * 60 * 60 * 1000;
  // oldUnbound と freshUnbound は両方未結合。future を渡すと両方掃除対象、staleMs を大きくすれば残る。
  assert.equal(api.sweepAntigravityPending(hookRoot, Date.now(), 24 * 60 * 60 * 1000), 0);
  assert.equal(api.sweepAntigravityPending(hookRoot, future, 24 * 60 * 60 * 1000), 2);
  assert.equal(existsSync(join(hookRoot, 'deliveries', oldUnbound)), false);
  assert.equal(existsSync(join(hookRoot, 'deliveries', freshUnbound)), false);
  assert.equal(existsSync(join(hookRoot, 'deliveries', bound)), true);
});


test('空の置き場ではPreInvocationが何も差し込まず、文字列化されたArgumentsも抽出できる', async t => {
  const p = makeProfile(fresh(t));
  assert.deepEqual(await api.handleAntigravityHook(p, event('PreInvocation', randomUUID()), api.antigravityHookRoot(p)), {});
  const lazyStringArgs = api.extractAntigravityToolCall(p, {
    toolCall: { id: 'toolu_str_1', name: 'call_mcp_tool', args: { ServerName: 'call-bridge', ToolName: 'call_open', Arguments: JSON.stringify({ b: 2, a: 1 }) } },
  });
  assert.deepEqual(lazyStringArgs, { request_id: 'toolu_str_1', tool_name: 'call_open', args: { b: 2, a: 1 } });
});
