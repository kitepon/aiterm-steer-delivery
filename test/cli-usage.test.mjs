import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-usage-'));
const profile = path.join(dir, 'profile.json');
fs.writeFileSync(profile, JSON.stringify({
  id: 'demo', display_name: 'Demo', setup_command: 'demo-setup', codex_steer_command: 'demo-steer', mcp_server: 'demo', dispatch_tools: ['t'],
  state_root: path.join(dir, 's'), config_root: path.join(dir, 'c'), hooks: { codex: 'c', claude: 'c', cursor: 'c', antigravity: 'a' },
  codex_client_name: 'demo', codex_hook_schema: 'demo.v1', backup_suffix: 'demo', channels: { x: 1 }, delivery_admission: { y: 1 },
}));
const failure = result => { const value = JSON.parse(result.stdout); assert.equal(result.status, 1); assert.equal(value.ok, false); return value; };

test('--help and -h print usage and exit 0, even next to --profile', () => {
  for (const args of [['--help'], ['-h'], ['--profile', '--help']]) {
    const result = run(...args);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Usage: aiterm-steer-delivery/);
    assert.match(result.stdout, /parent.*verify|wake/s);
  }
});

test('no arguments, unknown flags, bad values and missing files are clean CLI_USAGE errors', () => {
  const uuid = '11111111-1111-4111-8111-111111111111';
  const cases = [
    [[], /No command given/],
    [['--profile', profile, 'codex', 'verify', '--thread', uuid, '--codex_home', dir], /Unknown option/],
    [['--profile', profile, 'codex', 'wake', '--thread', uuid, '--delivery', uuid, '--delay', '5'], /Unknown option/],
    [['--profile', profile, 'codex', 'verify', '--thread', 'nope'], /must be a UUID/],
    [['--profile', profile, 'codex', 'parent', '--client', 'x', '--meta', '{bad'], /valid JSON/],
    [['--profile', profile, 'codex', 'setup', 'bogus'], /enable, disable, status/],
    [['--profile', profile, 'codex', 'submit', '--thread', uuid, '--delivery', uuid, '--text-file', path.join(dir, 'missing')], /Cannot read --text-file/],
    [['--profile', path.join(dir, 'missing.json'), 'codex', 'state'], /Cannot read profile file/],
  ];
  for (const [args, message] of cases) {
    const value = failure(run(...args));
    assert.equal(value.code, 'CLI_USAGE', args.join(' '));
    assert.match(value.message, message);
    assert.doesNotMatch(value.message, /ZodError|SyntaxError|at .*\(/);
  }
});

test('profile files accept channels, hooks.antigravity and delivery_admission', () => {
  const value = failure(run('--profile', profile, 'codex', 'bogus'));
  assert.match(value.message, /Unsupported command: bogus/);
});

test('a malformed profile is reported as CLI_USAGE', () => {
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{"id": 1}');
  assert.equal(failure(run('--profile', bad, 'codex', 'state')).code, 'CLI_USAGE');
  fs.writeFileSync(bad, 'not json');
  assert.match(failure(run('--profile', bad, 'codex', 'state')).message, /not valid JSON/);
});
