import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { handleCursorHook, handleAntigravityHook } from '../dist/index.js';

const fresh = t => { const root = mkdtempSync(join(tmpdir(), 'steer-hook-input-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; };
const profile = root => ({ id: 'hook-input', display_name: 'hook-input', setup_command: 'hook-input-setup', codex_steer_command: 'x', mcp_server: 'hook-input',
  dispatch_tools: ['call_send'], state_root: () => join(root, 'state'), config_root: () => join(root, 'config'),
  hooks: { codex: 'c', claude: 'c', cursor: 'c', antigravity: 'a' }, codex_client_name: 'h', codex_hook_schema: 'h.v1', backup_suffix: '.h' });
const coded = (code, kind) => error => error.delivery_code === code && error.outcome_unknown === false && error.constructor.name === kind;

test('Cursor hook input errors are coded and nothing is delivered', async t => {
  const p = profile(fresh(t)), root = fresh(t);
  const bad = ['', 'not json', '[]', 'null', '"text"', '{}', JSON.stringify({ hook_event_name: 'afterShell', conversation_id: 'c1' }),
    JSON.stringify({ hook_event_name: 'postToolUse' }), JSON.stringify({ hook_event_name: 'postToolUse', conversation_id: '../x' })];
  for (const raw of bad) await assert.rejects(handleCursorHook(p, raw, root), coded('CURSOR_HOOK_INPUT_INVALID', 'CursorDeliveryError'), raw);
  for (const name of ['afterMCPExecution', 'postToolUse', 'postToolUseFailure'])
    assert.deepEqual(await handleCursorHook(p, JSON.stringify({ hook_event_name: name, conversation_id: 'c1', tool_name: 'other' }), root), {});
});

test('Antigravity hook input errors are coded; the three registered events are accepted', async t => {
  const p = profile(fresh(t)), root = fresh(t), conv = randomUUID();
  const bad = ['', 'not json', '[]', 'null', '{}', JSON.stringify({ hookEventName: 'PostToolUse', conversationId: 'nope' }),
    JSON.stringify({ hookEventName: 'SessionStart', conversationId: conv })];
  for (const raw of bad) await assert.rejects(handleAntigravityHook(p, raw, root), coded('ANTIGRAVITY_HOOK_INPUT_INVALID', 'AntigravityDeliveryError'), raw);
  for (const name of ['PostToolUse', 'PreInvocation', 'Stop'])
    assert.deepEqual(await handleAntigravityHook(p, JSON.stringify({ hookEventName: name, conversationId: conv }), root), {});
});

const runMain = (t, body, input, extraEnv = {}) => {
  const root = fresh(t);
  const script = join(root, 'entry.mjs');
  const source = `import { ${body.fn} } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
const root = process.argv[2];
const profile = { id: 'e', display_name: 'e', setup_command: 'e', codex_steer_command: 'e', mcp_server: 'e', dispatch_tools: ['call_send'],
  state_root: () => root + '/state', config_root: () => root + '/config', hooks: { codex: 'c', claude: 'c', cursor: 'c', antigravity: 'a' },
  codex_client_name: 'e', codex_hook_schema: 'e.v1', backup_suffix: '.e' };
await ${body.call};`;
  writeFileSync(script, source);
  const result = spawnSync(process.execPath, [script, root], { input, encoding: 'utf8', env: { ...process.env, ...extraEnv } });
  return { root, result };
};

test('runAntigravityHookMain answers {} and exits 0 on malformed input, and logs only sanitized metadata', t => {
  const body = { fn: 'runAntigravityHookMain', call: "runAntigravityHookMain(profile, root + '/ag')" };
  const secret = 'SECRET-PROMPT-TEXT';
  const { root, result } = runMain(t, body, JSON.stringify({ hookEventName: 'Unknown', conversationId: randomUUID(), tool_output: secret }));
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '{}');
  const log = readFileSync(join(root, 'ag', 'hook-events.log'), 'utf8');
  assert.match(log, /ANTIGRAVITY_HOOK_INPUT_INVALID/);
  assert.doesNotMatch(log, new RegExp(secret));
  assert.deepEqual(Object.keys(JSON.parse(log.trim())).sort(), ['at', 'code', 'conversation_id', 'event', 'exit', 'ms']);
});

test('runCursorHookMain fails with a coded message on empty roots too, and writes the log to one root only', t => {
  const empty = runMain(t, { fn: 'runCursorHookMain', call: 'runCursorHookMain(profile, [])' }, 'not json');
  assert.equal(empty.result.status, 2);
  assert.match(empty.result.stderr, /CURSOR_HOOK_INPUT_INVALID/);
  const body = { fn: 'runCursorHookMain', call: "runCursorHookMain(profile, [root + '/a', root + '/b', root + '/c'])" };
  const { root, result } = runMain(t, body, JSON.stringify({ hook_event_name: 'postToolUse', conversation_id: 'conv-1', tool_output: 'SECRET' }));
  assert.equal(result.status, 0);
  assert.equal(existsSync(join(root, 'a', 'hook-events.log')), true);
  assert.equal(existsSync(join(root, 'b')), false);
  assert.equal(existsSync(join(root, 'c')), false);
  assert.doesNotMatch(readFileSync(join(root, 'a', 'hook-events.log'), 'utf8'), /SECRET/);
});
