import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { handleAntigravityHook, prepareAntigravityDelivery, submitAntigravityParentAnswer } from '../dist/index.js';

const fresh = t => { const root = mkdtempSync(join(tmpdir(), 'steer-claim-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; };
const profile = (root, run) => ({ id: 'agy', display_name: 'agy', setup_command: 's', dispatch_tools: [], mcp_server: 'srv',
  state_root: () => join(root, 'state'), config_root: () => join(root, 'config'), hooks: { codex: 'c', claude: 'c', cursor: 'c', antigravity: 'a' },
  codex_client_name: 'agy', codex_hook_schema: 'agy.v1', backup_suffix: '.agy', channels: {}, ...(run ? { delivery_admission: { required: true, run } } : {}) });
const hook = (name, conv) => JSON.stringify({ hookEventName: name, conversationId: conv });
const stored = (hookRoot, conv, text) => {
  const id = randomUUID(); prepareAntigravityDelivery({ kind: 'antigravity', hook_root: hookRoot, conversation_id: conv }, id);
  writeFileSync(join(hookRoot, 'deliveries', id, 'answer.json'), JSON.stringify({ delivery_id: id, text })); return id;
};
const texts = out => (out.injectSteps ?? []).map(step => step.systemMessage.systemMessage);

test('SEC-269: a hook takes a stored answer once; the next hook takes nothing', async t => {
  const root = fresh(t), p = profile(root), hookRoot = join(root, 'hooks'), conv = randomUUID();
  const id = stored(hookRoot, conv, 'one');
  assert.deepEqual(texts(await handleAntigravityHook(p, hook('PreInvocation', conv), hookRoot)), ['one']);
  assert.deepEqual(texts(await handleAntigravityHook(p, hook('PreInvocation', conv), hookRoot)), []);
  assert.ok(existsSync(join(hookRoot, 'deliveries', id, 'emitted.json')));
});

test('SEC-269: a taker that wins the claim after another finished takes nothing', async t => {
  const root = fresh(t), hookRoot = join(root, 'hooks'), conv = randomUUID();
  let gate, release = new Promise(resolve => { gate = resolve; }), first = true, emits = 0;
  const slow = profile(root, async (effect, action) => { emits++; if (first) { first = false; await release; } return action(); });
  const fast = profile(root, async (effect, action) => { emits++; return action(); });
  const d1 = stored(hookRoot, conv, 'one'), d2 = stored(hookRoot, conv, 'two');
  // B lists both, claims the first and waits inside admission; A then takes the second and releases its claim; B resumes on a settled second.
  const b = handleAntigravityHook(slow, hook('PreInvocation', conv), hookRoot);
  await new Promise(r => setTimeout(r, 50));
  const a = texts(await handleAntigravityHook(fast, hook('PreInvocation', conv), hookRoot));
  gate(); const bTexts = texts(await b);
  assert.deepEqual([...a, ...bTexts].sort(), ['one', 'two']);
  assert.equal(emits, 2, 'each answer is emitted once');
  for (const id of [d1, d2]) assert.ok(existsSync(join(hookRoot, 'deliveries', id, 'emitted.json')));
});

test('SEC-269: fencing after a failed.json with outcome_unknown true leaves that record untouched', async t => {
  const root = fresh(t), hookRoot = join(root, 'hooks'), conv = randomUUID(), id = randomUUID();
  const parent = { kind: 'antigravity', hook_root: hookRoot, conversation_id: conv };
  prepareAntigravityDelivery(parent, id);
  const failed = join(hookRoot, 'deliveries', id, 'failed.json');
  const wake = async () => {
    writeFileSync(failed, JSON.stringify({ delivery_id: id, code: 'ANTIGRAVITY_SEND_FAILED', message: 'lost', outcome_unknown: true }));
    throw Object.assign(new Error('refused'), { delivery_code: 'DELIVERY_ADMISSION_REFUSED', outcome_unknown: false });
  };
  await assert.rejects(submitAntigravityParentAnswer(parent, id, 'text', 2000, undefined, { wake, pollMs: 10 }), error => error.outcome_unknown === true);
  assert.equal(JSON.parse(readFileSync(failed, 'utf8')).outcome_unknown, true);
  assert.ok(!existsSync(join(hookRoot, 'deliveries', id, 'claim.json')));
});
