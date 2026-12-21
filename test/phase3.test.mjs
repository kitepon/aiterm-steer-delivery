import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, utimesSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readProcessIdentities, readProcessIdentitiesAsync, openChannel, sendToChannel, channelDeliveryState, takeAntigravityChannelTexts,
  bindAntigravityChannel, receiveFromChannel, handleAntigravityHook, prepareAntigravityDelivery, submitAntigravityParentAnswer,
  antigravityHookRoot, antigravityCallDigest } from '../dist/index.js';
import { closeChannel, sweepChannelRetentionThrottled } from '../dist/channel.js';
import { sweepAntigravityRetentionThrottled } from '../dist/antigravity-receiver.js';
import { waitForFileState } from '../dist/files.js';

const fresh = t => { const root = mkdtempSync(join(tmpdir(), 'steer-p3-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; };
const profile = (root, run) => ({ id: 'agy', display_name: 'agy', setup_command: 'setup', dispatch_tools: ['call_send'], mcp_server: 'srv',
  state_root: () => join(root, 'state'), config_root: () => join(root, 'config'),
  hooks: { codex: 'c', claude: 'c', cursor: 'c', antigravity: 'a' }, codex_client_name: 'agy', codex_hook_schema: 'agy.v1', backup_suffix: '.agy', channels: {},
  ...(run ? { delivery_admission: { required: true, run } } : {}) });
const channelsRoot = p => join(p.state_root(), 'steer-channels');
const old = (file, ms) => { const at = new Date(Date.now() - ms); utimesSync(file, at, at); };
const DAY = 86_400_000;
const hook = (name, conv, extra = {}) => JSON.stringify({ hookEventName: name, conversationId: conv, ...extra });

test('F4: the async identity probe returns what the sync probe returns, and nothing for absent or no pids', async () => {
  assert.deepEqual(await readProcessIdentitiesAsync([process.pid]), readProcessIdentities([process.pid]));
  assert.deepEqual(await readProcessIdentitiesAsync([]), []);
  assert.deepEqual(await readProcessIdentitiesAsync([2 ** 22 + 12345]), []);
  await assert.rejects(readProcessIdentitiesAsync([-1]));
});

test('F4: waitForFileState awaits an async inspect, one at a time, and re-checks once after a change that arrived meanwhile', async t => {
  const dir = fresh(t); let calls = 0, concurrent = 0, max = 0;
  const waiting = waitForFileState(dir, async () => {
    calls++; concurrent++; max = Math.max(max, concurrent);
    await new Promise(r => setTimeout(r, 40)); concurrent--;
    return existsSync(join(dir, 'done')) ? 'ready' : undefined;
  }, 5000);
  await new Promise(r => setTimeout(r, 10));
  writeFileSync(join(dir, 'a'), '1'); writeFileSync(join(dir, 'done'), '1');
  assert.equal(await waiting, 'ready');
  assert.equal(max, 1);
  assert.equal(await waitForFileState(dir, () => 'sync'), 'sync');
});

test('F1: antigravity channels are indexed unbound, move to the conversation on bind, and the hook reads only that index', async t => {
  const p = profile(fresh(t)), conv = randomUUID(), other = randomUUID();
  const ch = openChannel(p, { kind: 'antigravity', tool_name: 'call_send', args_digest: 'd' });
  const root = channelsRoot(p);
  assert.ok(existsSync(join(root, 'antigravity-unbound', ch.channel_id)));
  assert.equal(bindAntigravityChannel(p, conv, 'call_send', 'd'), ch.channel_id);
  assert.ok(!existsSync(join(root, 'antigravity-unbound', ch.channel_id)));
  assert.ok(existsSync(join(root, 'antigravity-conversations', conv, ch.channel_id)));
  await sendToChannel(p, ch.channel_id, randomUUID(), 'hello');
  assert.deepEqual(await takeAntigravityChannelTexts(p, other), []);
  assert.deepEqual(await takeAntigravityChannelTexts(p, conv), ['hello']);
  closeChannel(p, ch.channel_id, 'test');
  assert.ok(!existsSync(join(root, 'antigravity-conversations', conv, ch.channel_id)));
});

test('F1: a crash between bind.json and the conversation index is finished by the next bind scan', async t => {
  const p = profile(fresh(t)), conv = randomUUID();
  const ch = openChannel(p, { kind: 'antigravity', tool_name: 'call_send', args_digest: 'd' });
  writeFileSync(join(channelsRoot(p), ch.channel_id, 'bind.json'), JSON.stringify({ conversation_id: conv }));
  assert.equal(bindAntigravityChannel(p, randomUUID(), 'call_send', 'd'), null);
  assert.ok(existsSync(join(channelsRoot(p), 'antigravity-conversations', conv, ch.channel_id)));
  assert.ok(!existsSync(join(channelsRoot(p), 'antigravity-unbound', ch.channel_id)));
});

test('F1: channels from before the indexes are backfilled once, then read through the index', async t => {
  const p = profile(fresh(t)), conv = randomUUID();
  const ch = openChannel(p, { kind: 'antigravity', conversation_id: conv });
  await sendToChannel(p, ch.channel_id, randomUUID(), 'legacy');
  rmSync(join(channelsRoot(p), 'antigravity-conversations'), { recursive: true });
  rmSync(join(channelsRoot(p), '.index-v1'), { force: true });
  assert.deepEqual(await takeAntigravityChannelTexts(p, conv), ['legacy']);
  assert.ok(existsSync(join(channelsRoot(p), '.index-v1')));
});

test('F1: the retention sweep never touches open channels, and keeps unknown claims for 7 days', async t => {
  const p = profile(fresh(t)), root = channelsRoot(p);
  const open = openChannel(p, null), closed = openChannel(p, null), unknown = openChannel(p, null);
  closeChannel(p, closed.channel_id, 'test');
  const uid = randomUUID();
  mkdirSync(join(root, unknown.channel_id, 'claims'), { recursive: true });
  writeFileSync(join(root, unknown.channel_id, 'claims', uid + '.json'), JSON.stringify({ state: 'unknown' }));
  closeChannel(p, unknown.channel_id, 'test');
  sweepChannelRetentionThrottled(p, Date.now() + 2 * DAY);
  assert.ok(existsSync(join(root, open.channel_id)));
  assert.ok(!existsSync(join(root, closed.channel_id)));
  assert.ok(existsSync(join(root, unknown.channel_id)));
  sweepChannelRetentionThrottled(p, Date.now() + 8 * DAY);
  assert.ok(!existsSync(join(root, unknown.channel_id)));
  assert.ok(existsSync(join(root, open.channel_id)));
});

test('F1: one-shot deliveries are indexed, unlinked when emitted, and swept after 24 h (unknown failures after 7 days)', async t => {
  const p = profile(fresh(t)), hookRoot = antigravityHookRoot(p), conv = randomUUID();
  const parent = { kind: 'antigravity', hook_root: hookRoot };
  const id = randomUUID();
  prepareAntigravityDelivery(parent, id, { tool_name: 'call_send', args: { a: 1 } });
  assert.ok(existsSync(join(hookRoot, 'pending', id)));
  await handleAntigravityHook(p, hook('PostToolUse', conv, { toolCall: { name: 'mcp_srv_call_send', args: { a: 1 } } }), hookRoot);
  assert.ok(!existsSync(join(hookRoot, 'pending', id)));
  assert.ok(existsSync(join(hookRoot, 'conversations', conv, id)));
  writeFileSync(join(hookRoot, 'deliveries', id, 'answer.json'), JSON.stringify({ delivery_id: id, text: 'one-shot' }));
  const out = await handleAntigravityHook(p, hook('PreInvocation', conv), hookRoot);
  assert.equal(out.injectSteps[0].systemMessage.systemMessage, 'one-shot');
  assert.ok(!existsSync(join(hookRoot, 'conversations', conv, id)));
  const unknownId = randomUUID(), failedDir = join(hookRoot, 'deliveries', unknownId);
  mkdirSync(failedDir); writeFileSync(join(failedDir, 'failed.json'), JSON.stringify({ outcome_unknown: true }));
  sweepAntigravityRetentionThrottled(hookRoot, Date.now() + 2 * DAY);
  assert.ok(!existsSync(join(hookRoot, 'deliveries', id)));
  assert.ok(existsSync(failedDir));
  sweepAntigravityRetentionThrottled(hookRoot, Date.now() + 20 * DAY);
  assert.ok(!existsSync(failedDir));
});

// The lock is platform independent; the fake agy is a POSIX shell script, and Windows cannot spawn a .cmd shim without a shell (same skip as antigravity-receiver.test.mjs).
test('F2: a burst of sends to an idle conversation starts one agy and asks wake admission once; the first hook re-arms the waker', { skip: process.platform === 'win32' }, async t => {
  const root = fresh(t), bin = join(root, 'bin'), log = join(root, 'agy.log');
  mkdirSync(bin);
  writeFileSync(join(bin, 'agy'), '#!/bin/sh\necho "$@" >> ' + JSON.stringify(log) + '\nsleep 3\n'); chmodSync(join(bin, 'agy'), 0o755);
  const saved = process.env.PATH; process.env.PATH = bin + delimiter + saved; t.after(() => { process.env.PATH = saved; });
  const stages = [];
  const p = profile(root, async (effect, action) => { stages.push(effect.stage); return action(); });
  const conv = randomUUID();
  const ch = openChannel(p, { kind: 'antigravity', conversation_id: conv });
  await Promise.all([1, 2, 3, 4, 5].map(i => sendToChannel(p, ch.channel_id, randomUUID(), 'm' + i)));
  await new Promise(r => setTimeout(r, 300));
  await sendToChannel(p, ch.channel_id, randomUUID(), 'late');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
  assert.equal(stages.filter(s => s === 'wake').length, 1);
  const waking = join(antigravityHookRoot(p), 'waking', conv + '.json');
  assert.ok(existsSync(waking));
  await handleAntigravityHook(p, hook('PreInvocation', conv), antigravityHookRoot(p));
  assert.ok(!existsSync(waking));
});

test('F2: a dead waker is reclaimed; a refused wake removes its own lock', async t => {
  const root = fresh(t); let refuse = true, wakes = 0;
  const p = profile(root, async (effect, action) => {
    if (effect.stage === 'wake') { wakes++; if (refuse) { const e = new Error('refused'); e.outcome_unknown = false; throw e; } }
    return action();
  });
  const conv = randomUUID(), hookRoot = antigravityHookRoot(p), waking = join(hookRoot, 'waking', conv + '.json');
  const ch = openChannel(p, { kind: 'antigravity', conversation_id: conv });
  const saved = process.env.PATH; process.env.PATH = ''; t.after(() => { process.env.PATH = saved; });
  await sendToChannel(p, ch.channel_id, randomUUID(), 'a');
  assert.ok(!existsSync(waking));
  mkdirSync(join(hookRoot, 'waking'), { recursive: true });
  writeFileSync(waking, JSON.stringify({ state: 'spawned', pid: 2 ** 22 + 99, started_identity: 'gone' }));
  refuse = false;
  await sendToChannel(p, ch.channel_id, randomUUID(), 'b');
  assert.equal(wakes, 2);
});

test('F3: closing a channel prunes its indexes even when channel.json is gone', async t => {
  const p = profile(fresh(t)), sid = randomUUID();
  const hook_root = join(fresh(t), 'hooks'), request_id = randomUUID();
  mkdirSync(join(hook_root, request_id), { recursive: true });
  writeFileSync(join(hook_root, request_id, 'request.json'), JSON.stringify({ session_id: sid, parent_pid: process.pid, parent_started_identity: readProcessIdentities([process.pid])[0].started_identity }));
  const ch = openChannel(p, { kind: 'claude', request_id, session_id: sid, hook_root });
  const entry = join(channelsRoot(p), 'claude-sessions', sid, ch.channel_id);
  assert.ok(existsSync(entry));
  rmSync(join(channelsRoot(p), ch.channel_id, 'channel.json'));
  assert.doesNotThrow(() => closeChannel(p, ch.channel_id, 'test'));
  assert.ok(existsSync(join(channelsRoot(p), ch.channel_id, 'closed.json')));
});

test('F5: a gone reader leaves queued text queued and reports reader_gone', async t => {
  const p = profile(fresh(t));
  const ch = openChannel(p, null), id = randomUUID();
  await sendToChannel(p, ch.channel_id, id, 'keep');
  const result = await receiveFromChannel(p, ch.channel_id, { poll_ms: 10, reader: { gone: Promise.resolve(), probe: async () => false } });
  assert.equal(result.outcome, 'reader_gone');
  assert.equal(channelDeliveryState(p, ch.channel_id, id), 'queued');
  const probed = await receiveFromChannel(p, ch.channel_id, { poll_ms: 10, reader: { gone: new Promise(() => {}), probe: async () => false } });
  assert.equal(probed.outcome, 'reader_gone');
  assert.equal(channelDeliveryState(p, ch.channel_id, id), 'queued');
  const alive = await receiveFromChannel(p, ch.channel_id, { poll_ms: 10, reader: { gone: new Promise(() => {}), probe: async () => true } });
  assert.equal(alive.outcome, 'delivered');
});

test('F5: the channel receiver exits 5 without printing when its reader leaves, and later text stays queued', async t => {
  const root = fresh(t), dist = pathToFileURL(join(process.cwd(), 'dist/index.js')).href;
  const profileSource = `const root=${JSON.stringify(root)};const p={id:'x',display_name:'x',setup_command:'s',dispatch_tools:[],state_root:()=>root+'/state',config_root:()=>root+'/c',hooks:{codex:'c',claude:'c',cursor:'c',antigravity:'a'},codex_client_name:'x',codex_hook_schema:'v',backup_suffix:'.x',channels:{}};`;
  const lib = await import(dist), p = profile(root);
  p.state_root = () => root + '/state';
  const ch = openChannel(p, null);
  const script = join(root, 'receive.mjs');
  writeFileSync(script, `import { runChannelReceiveMain } from ${JSON.stringify(dist)};${profileSource}await runChannelReceiveMain(p,['--channel',${JSON.stringify(ch.channel_id)}],undefined);`);
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => { out += d; });
  const exited = new Promise(resolve => child.on('exit', resolve));
  await new Promise(r => setTimeout(r, 300)); child.stdout.destroy();
  await new Promise(r => setTimeout(r, 300));
  const id = randomUUID();
  await sendToChannel(p, ch.channel_id, id, 'after the reader left');
  assert.equal(await Promise.race([exited, new Promise(r => setTimeout(() => { child.kill(); r('hung'); }, 5000))]), 5);
  assert.equal(out, '');
  assert.equal(channelDeliveryState(p, ch.channel_id, id), 'queued');
});
