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
      antigravity_sidecar: 'call-bridge-antigravity-sidecar.mjs',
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

test('mergeAntigravityParentHooks と mergeAntigravitySidecar は他製品のgroupや既存configを壊さずに登録・検証・解除できる', t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hooksFile = join(root, 'gemini', 'hooks.json');
  const configFile = join(root, 'gemini', 'config.json');
  const sidecarFile = join(root, 'gemini', 'sidecars', api.antigravitySidecarId(p), 'sidecar.json');

  mkdirSync(join(root, 'gemini'), { recursive: true });
  writeFileSync(hooksFile, JSON.stringify({
    'aiterm-native': { SessionStart: [{ type: 'command', command: '/opt/node /aiterm/antigravity-hook.js SessionStart', timeout: 10 }] },
  }, null, 2) + '\n');
  writeFileSync(configFile, JSON.stringify({
    theme: 'dark',
    sidecars: { 'other-sidecar': { enabled: true, projectId: 'proj-1' } },
  }, null, 2) + '\n');

  const hookRuntime = { command: process.execPath, script: '/opt/call-bridge/call-bridge-antigravity-hook.mjs' };
  const sidecarRuntime = { command: process.execPath, script: '/opt/call-bridge/call-bridge-antigravity-sidecar.mjs' };

  assert.equal(api.mergeAntigravityParentHooks(p, hooksFile, hookRuntime), 'configured');
  assert.equal(api.mergeAntigravityParentHooks(p, hooksFile, hookRuntime), 'unchanged');
  assert.equal(api.mergeAntigravitySidecar(p, sidecarFile, configFile, sidecarRuntime), 'configured');
  assert.equal(api.mergeAntigravitySidecar(p, sidecarFile, configFile, sidecarRuntime), 'unchanged');

  const hooksDoc = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.ok(hooksDoc['aiterm-native'], '既存の aiterm-native group を保持');
  assert.equal(api.antigravityParentHooksRegistered(p, hooksDoc), true);

  const configDoc = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(configDoc.theme, 'dark');
  assert.deepEqual(configDoc.sidecars['other-sidecar'], { enabled: true, projectId: 'proj-1' });
  assert.equal(api.antigravitySidecarEnabled(p, configDoc, sidecarFile), true);

  const parent = api.antigravityParentFromRequest(p, 'antigravity', { hooksFile, configFile, sidecarFile });
  assert.deepEqual(parent, { kind: 'antigravity', hook_root: api.antigravityHookRoot(p) });

  assert.equal(api.removeAntigravityParentHooks(p, hooksFile), 'removed');
  assert.equal(api.removeAntigravityParentHooks(p, hooksFile), 'unchanged');
  assert.equal(api.removeAntigravitySidecar(p, sidecarFile, configFile), 'removed');
  assert.equal(api.removeAntigravitySidecar(p, sidecarFile, configFile), 'unchanged');

  const hooksAfter = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.ok(hooksAfter['aiterm-native']);
  assert.equal(hooksAfter['call-bridge-steer'], undefined);
  assert.equal(existsSync(sidecarFile), false);
  const configAfter = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.deepEqual(configAfter.sidecars['other-sidecar'], { enabled: true, projectId: 'proj-1' });
  assert.equal(configAfter.sidecars['call-bridge-steer'], undefined);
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

test('単発配送: PostToolUse(lazy call_mcp_tool)でconversationIdへ結び、Sidecarが1回だけ配送してemittedにする', async t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hookRoot = api.antigravityHookRoot(p);
  const parent = { kind: 'antigravity', hook_root: hookRoot };
  const deliveryId = randomUUID();
  const convId = randomUUID();

  api.prepareAntigravityDelivery(parent, deliveryId, {
    tool_name: 'call_open',
    args: { recipient: 'bot-1', body: 'hi' },
  });

  // PostToolUse は常に空 JSON を返す（PreToolUse 権限判定へ干渉しない）
  const hookOut = api.handleAntigravityHook(p, JSON.stringify({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    toolCall: {
      id: 'toolu_lazy_1',
      name: 'call_mcp_tool',
      args: { ServerName: 'call-bridge', ToolName: 'call_open', Arguments: { body: 'hi', recipient: 'bot-1' } },
    },
  }), hookRoot);
  assert.deepEqual(hookOut, {});

  const delivered = [];
  const submitPromise = api.submitAntigravityParentAnswer(parent, deliveryId, '返答です', 5_000, p);
  await new Promise(resolve => setTimeout(resolve, 30));

  const count1 = await api.drainAntigravityDeliveries(p, hookRoot, {
    deliver: async (conv, text) => { delivered.push({ conv, text }); },
  });
  assert.equal(count1, 1);
  assert.deepEqual(await submitPromise, { queued_submission_id: null });
  assert.deepEqual(delivered, [{ conv: convId, text: '返答です' }]);

  // 2巡目は重複配送しない
  const count2 = await api.drainAntigravityDeliveries(p, hookRoot, {
    deliver: async (conv, text) => { delivered.push({ conv, text }); },
  });
  assert.equal(count2, 0);
  assert.equal(delivered.length, 1);
});

test('単発配送: 配送失敗時は failed.json (outcome_unknown: true) を残して自動再送しない', async t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const hookRoot = api.antigravityHookRoot(p);
  const convId = randomUUID();
  const parent = { kind: 'antigravity', hook_root: hookRoot, conversation_id: convId };
  const deliveryId = randomUUID();

  api.prepareAntigravityDelivery(parent, deliveryId);
  const submitPromise = api.submitAntigravityParentAnswer(parent, deliveryId, '本文', 5_000, p);
  await new Promise(resolve => setTimeout(resolve, 30));

  let attempts = 0;
  await api.drainAntigravityDeliveries(p, hookRoot, {
    deliver: async () => {
      attempts += 1;
      throw new api.AntigravityDeliveryError('ANTIGRAVITY_SEND_FAILED', 'simulated failure', true);
    },
  });

  await assert.rejects(submitPromise, error =>
    error instanceof api.AntigravityDeliveryError &&
    error.delivery_code === 'ANTIGRAVITY_SEND_FAILED' &&
    error.outcome_unknown === true,
  );
  // 次巡でも自動再送しない
  await api.drainAntigravityDeliveries(p, hookRoot, {
    deliver: async () => { attempts += 1; },
  });
  assert.equal(attempts, 1);
});

test('deliverAntigravityMessage は agentapi send-message <id> -- <text> を呼び、欠測は not_sent、非0終了は outcome_unknown にする', async t => {
  const root = fresh(t);
  const convId = randomUUID();

  // 1) 存在しないコマンドは outcome_unknown: false
  await assert.rejects(
    api.deliverAntigravityMessage(convId, 'hello', { command: join(root, 'no-such-agentapi') }),
    error => error instanceof api.AntigravityDeliveryError && error.delivery_code === 'ANTIGRAVITY_AGENTAPI_UNAVAILABLE' && error.outcome_unknown === false,
  );

  if (process.platform === 'win32') return;

  // 2) 偽 agentapi で引数と -- 区切り（ハイフン始まりの本文）を確認
  const captureFile = join(root, 'captured.json');
  const fakeOk = join(root, 'fake-agentapi-ok');
  writeFileSync(fakeOk, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(process.argv.slice(2)));\n`);
  chmodSync(fakeOk, 0o755);

  await api.deliverAntigravityMessage(convId, '--leading-dash\n2行目', { command: fakeOk });
  assert.deepEqual(JSON.parse(readFileSync(captureFile, 'utf8')), ['send-message', convId, '--', '--leading-dash\n2行目']);

  // 3) 非0終了は outcome_unknown: true
  const fakeFail = join(root, 'fake-agentapi-fail');
  writeFileSync(fakeFail, `#!${process.execPath}\nprocess.stderr.write('boom\\n'); process.exit(1);\n`);
  chmodSync(fakeFail, 0o755);

  await assert.rejects(
    api.deliverAntigravityMessage(convId, 'hello', { command: fakeFail }),
    error => error instanceof api.AntigravityDeliveryError && error.delivery_code === 'ANTIGRAVITY_SEND_FAILED' && error.outcome_unknown === true,
  );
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
  const submitPromise = api.submitAntigravityParentAnswer(parent, deliveryId, '本文', 5_000, p);
  await new Promise(resolve => setTimeout(resolve, 30));
  await api.drainAntigravityDeliveries(p, hookRoot, { deliver: async () => {} });
  await submitPromise;

  assert.deepEqual(seen, [
    { vendor: 'antigravity', stage: 'queue', ids: [deliveryId] },
    { vendor: 'antigravity', stage: 'emit', ids: [deliveryId] },
  ]);
});

test('channel: antigravity channel を PostToolUse で結び、Sidecar drain で順序通りに配送して emitted / unknown を保つ', async t => {
  const root = fresh(t);
  const p = makeProfile(root);
  const convId = randomUUID();
  const digest = api.antigravityCallDigest('call_open', { to: 'tronie' });
  const channel = api.openChannel(p, { kind: 'antigravity', tool_name: 'call_open', args_digest: digest });
  assert.equal(channel.kind, 'antigravity');

  const d1 = randomUUID();
  const d2 = randomUUID();
  assert.deepEqual(await api.sendToChannel(p, channel.channel_id, d1, '1通目'), { state: 'queued', queued_submission_id: null });
  assert.equal(api.channelDeliveryState(p, channel.channel_id, d1), 'queued');

  // 未結合のうちは drain しても配送されない
  const delivered = [];
  assert.equal(await api.drainAntigravityChannels(p, async (conv, text) => { delivered.push({ conv, text }); }), 0);
  assert.equal(api.channelDeliveryState(p, channel.channel_id, d1), 'queued');

  // PostToolUse hook で conversationId へ結合
  api.handleAntigravityHook(p, JSON.stringify({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    toolCall: {
      id: 'toolu_ch_1',
      name: 'call_mcp_tool',
      args: { ServerName: 'call-bridge', ToolName: 'call_open', Arguments: { to: 'tronie' } },
    },
  }), api.antigravityHookRoot(p), {
    bindChannel: (conv, toolName, d, reqId) => api.bindAntigravityChannel(p, conv, toolName, d, reqId),
  });

  // 結合後の drain で 1通目が配送される
  assert.equal(await api.drainAntigravityChannels(p, async (conv, text) => { delivered.push({ conv, text }); }), 1);
  assert.deepEqual(delivered, [{ conv: convId, text: '1通目' }]);
  assert.equal(api.channelDeliveryState(p, channel.channel_id, d1), 'emitted');

  // 2通目で deliver が失敗すると unknown に留まり、再送しない
  await api.sendToChannel(p, channel.channel_id, d2, '2通目');
  let failCalls = 0;
  assert.equal(await api.drainAntigravityChannels(p, async () => { failCalls += 1; throw new Error('network'); }), 0);
  assert.equal(api.channelDeliveryState(p, channel.channel_id, d2), 'unknown');
  assert.equal(await api.drainAntigravityChannels(p, async () => { failCalls += 1; }), 0);
  assert.equal(failCalls, 1);
});

test('resolveAntigravityAgentApi は明示 → PATH → ~/.gemini/antigravity-cli/bin の順で解決し、Windowsの.exe/.cmdも拾う', t => {
  const root = fresh(t);
  assert.equal(api.resolveAntigravityAgentApi({ command: '/custom/agentapi', home: root, envPath: '' }), '/custom/agentapi');

  const cliBin = join(root, '.gemini', 'antigravity-cli', 'bin');
  mkdirSync(cliBin, { recursive: true });
  const posixBin = join(cliBin, 'agentapi');
  writeFileSync(posixBin, '');
  assert.equal(api.resolveAntigravityAgentApi({ home: root, platform: 'darwin', envPath: '' }), posixBin);

  const winBin = join(cliBin, 'agentapi.exe');
  writeFileSync(winBin, '');
  assert.equal(api.resolveAntigravityAgentApi({ home: root, platform: 'win32', envPath: '' }), winBin);

  const pathDir = join(root, 'path-bin');
  mkdirSync(pathDir, { recursive: true });
  writeFileSync(join(pathDir, 'agentapi'), '');
  assert.equal(api.resolveAntigravityAgentApi({ home: root, platform: 'darwin', envPath: pathDir }), 'agentapi');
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

test('空の deliveries / channels では Sidecar drain が deliver を呼ばず即 0 を返し、文字列化された Arguments も抽出できる', async t => {
  const root = fresh(t);
  const p = makeProfile(root);
  let called = 0;
  assert.equal(await api.drainAntigravityDeliveries(p, api.antigravityHookRoot(p), { deliver: async () => { called += 1; } }), 0);
  assert.equal(await api.drainAntigravityChannels(p, async () => { called += 1; }), 0);
  assert.equal(called, 0);

  const lazyStringArgs = api.extractAntigravityToolCall(p, {
    toolCall: {
      id: 'toolu_str_1',
      name: 'call_mcp_tool',
      args: { ServerName: 'call-bridge', ToolName: 'call_open', Arguments: JSON.stringify({ b: 2, a: 1 }) },
    },
  });
  assert.deepEqual(lazyStringArgs, { request_id: 'toolu_str_1', tool_name: 'call_open', args: { b: 2, a: 1 } });
});
