import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { liveNodeExecutable, resolveAntigravityCli, wakeAntigravityConversation, resolveCodexExecutable, findDesktopBinary } from '../dist/index.js';
import { resolveAbsoluteOnPath } from '../dist/executable-path.js';
import { CODEX_DESKTOP_APP_REQUIREMENT, CODEX_DESKTOP_BINARY_REQUIREMENT } from '../dist/codex-binary.js';

const EXE = process.platform === 'win32' ? '.exe' : ''; // Windows only runs files with an executable extension
// Leave the directory first: Windows cannot delete the current directory (EBUSY), and t.after hooks may run in either order.
const fresh = t => { const root = realpathSync(mkdtempSync(join(tmpdir(), 'steer-sec-'))); t.after(() => { if (process.cwd().startsWith(root)) process.chdir(tmpdir()); rmSync(root, { recursive: true, force: true }); }); return root; };
const plant = (dir, name) => { mkdirSync(dir, { recursive: true }); const file = join(dir, name); writeFileSync(file, '#!/bin/sh\nexit 0\n'); chmodSync(file, 0o755); return file; };
const inCwd = (t, dir) => { const before = process.cwd(); process.chdir(dir); t.after(() => process.chdir(before)); };
const env = (t, values) => { const saved = {}; for (const [key, value] of Object.entries(values)) { saved[key] = process.env[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }); };

// ---- SEC-267 ----
test('SEC-267: the lookup skips empty and relative PATH entries and never reads the current directory', t => {
  const root = fresh(t), bin = join(root, 'bin');
  plant(root, 'tool' + EXE); const real = plant(bin, 'tool' + EXE);
  inCwd(t, root);
  assert.equal(resolveAbsoluteOnPath('tool', { pathValue: ['', '.', 'bin', root.slice(0, 0)].join(delimiter) }), null);
  assert.equal(resolveAbsoluteOnPath('tool', { pathValue: ['', '.', 'bin', bin].join(delimiter) }), real);
});

test('SEC-267: Windows order is .exe .com .cmd .bat, Path is case-insensitive, drive-less and relative entries are ignored', () => {
  const files = new Set(['C:\\tools\\codex.cmd', 'C:\\tools\\codex.exe', 'D:\\bare\\codex', 'codex.exe', '.\\codex.exe', '\\rooted\\codex.exe']);
  const isFile = file => files.has(file);
  const base = { platform: 'win32', isFile };
  assert.equal(resolveAbsoluteOnPath('codex', { ...base, env: { Path: ['.', '\\rooted', 'C:\\tools', ''].join(';') } }), 'C:\\tools\\codex.exe');
  files.delete('C:\\tools\\codex.exe');
  assert.equal(resolveAbsoluteOnPath('codex', { ...base, env: { pAtH: 'C:\\tools' } }), 'C:\\tools\\codex.cmd');
  assert.equal(resolveAbsoluteOnPath('codex', { ...base, env: { PATH: 'D:\\bare' } }), null);
  assert.equal(resolveAbsoluteOnPath('codex', { ...base, env: { PATH: 'D:\\bare' }, bare: true }), 'D:\\bare\\codex');
  assert.equal(resolveAbsoluteOnPath('pwsh.exe', { ...base, env: { PATH: '.;pwsh' } }), null);
});

test('SEC-267: agy is resolved to an absolute path; a planted agy in the current directory or a relative PATH is never used', async t => {
  const root = fresh(t), bin = join(root, 'bin'), home = join(root, 'home');
  plant(root, 'agy' + EXE); inCwd(t, root);
  for (const envPath of ['', '.', ['', '.', 'bin'].join(delimiter)]) assert.equal(resolveAntigravityCli({ home, platform: process.platform, envPath }), null);
  const real = plant(bin, 'agy' + EXE);
  assert.equal(resolveAntigravityCli({ home, platform: process.platform, envPath: ['.', bin].join(delimiter) }), real);
  env(t, { PATH: '.', HOME: home });
  await assert.rejects(wakeAntigravityConversation('00000000-0000-4000-8000-000000000001', { env: {} }), error => error.delivery_code === 'ANTIGRAVITY_CLI_UNAVAILABLE' && error.outcome_unknown === false);
});

test('SEC-267: node is never the bare name; a missing runtime stops with node_runtime_unavailable', t => {
  const root = fresh(t), bin = join(root, 'bin');
  plant(root, 'node' + EXE); inCwd(t, root);
  const gone = join(root, 'missing', 'node');
  assert.throws(() => liveNodeExecutable(gone, file => file.startsWith(root) && !file.startsWith(gone), { PATH: ['', '.', 'bin'].join(delimiter) }, process.platform), error => error.code === 'node_runtime_unavailable');
  const real = plant(bin, 'node' + EXE);
  assert.equal(liveNodeExecutable(gone, file => file === real, { PATH: ['.', bin].join(delimiter) }, process.platform), real);
  assert.equal(liveNodeExecutable(), process.execPath);
});

test('SEC-267: codex is found only in absolute PATH directories', t => {
  const root = fresh(t), bin = join(root, 'bin');
  plant(root, 'codex' + EXE); inCwd(t, root);
  env(t, { CODEX_BIN: undefined, HOME: join(root, 'home'), PATH: ['', '.', 'bin'].join(delimiter) });
  assert.equal(resolveCodexExecutable(), null);
  const real = plant(bin, 'codex' + EXE);
  process.env.PATH = ['.', bin].join(delimiter);
  assert.equal(resolveCodexExecutable(), real);
});

// ---- SEC-268 ----
function desktop(t, apps) {
  const root = fresh(t), paths = {};
  for (const name of apps) { const app = join(root, name + '.app'); plant(join(app, 'Contents', 'Resources'), 'codex'); paths[name] = app; }
  return { paths, list: Object.values(paths).join('\n') };
}
const fakeRun = (list, signedApps, calls) => (file, args) => {
  calls.push([file, ...args]);
  if (file === '/usr/bin/mdfind') return { status: 0, stdout: list };
  if (file === '/usr/libexec/PlistBuddy') return { status: 0, stdout: 'com.openai.codex\n' };
  if (file === '/usr/bin/codesign') {
    const [verify, strict, flag, requirement, target] = args;
    assert.deepEqual([verify, strict, flag], ['--verify', '--strict', '-R']);
    const isBinary = !target.endsWith('.app'); // separator agnostic: the app path ends in .app, the CLI path does not
    assert.equal(requirement, isBinary ? CODEX_DESKTOP_BINARY_REQUIREMENT : CODEX_DESKTOP_APP_REQUIREMENT);
    return { status: signedApps.some(app => target.startsWith(app)) ? 0 : 3 };
  }
  throw new Error('unexpected tool ' + file);
};

test('SEC-268: the signer requirement pins OpenAI team 2DC432GLL2 on the Developer ID chain', () => {
  for (const requirement of [CODEX_DESKTOP_APP_REQUIREMENT, CODEX_DESKTOP_BINARY_REQUIREMENT]) {
    assert.match(requirement, /anchor apple generic/);
    assert.match(requirement, /1\.2\.840\.113635\.100\.6\.2\.6/);
    assert.match(requirement, /1\.2\.840\.113635\.100\.6\.1\.13/);
    assert.match(requirement, /leaf\[subject\.OU\] = "2DC432GLL2"/);
  }
  assert.match(CODEX_DESKTOP_APP_REQUIREMENT, /identifier "com\.openai\.codex"/);
});

test('SEC-268: an OpenAI-signed bundle is found and used', t => {
  const { paths, list } = desktop(t, ['official']), calls = [], ran = [];
  const binary = findDesktopBinary(fakeRun(list, [paths.official], calls), file => { ran.push(file); return 'codex-cli 0.200.0'; });
  assert.equal(binary, join(paths.official, 'Contents', 'Resources', 'codex'));
  assert.deepEqual(ran, [binary]);
});

test('SEC-268: a bundle not signed by OpenAI alone is rejected and never run', t => {
  const { list } = desktop(t, ['selfsigned']), ran = [];
  assert.throws(() => findDesktopBinary(fakeRun(list, [], []), file => { ran.push(file); return 'codex-cli 0.200.0'; }), error => error.code === 'codex_desktop_not_identified');
  assert.deepEqual(ran, []);
});

test('SEC-268: a self-signed bundle beside the official one is ignored and the official one is still chosen', t => {
  const { paths, list } = desktop(t, ['selfsigned', 'official']), ran = [];
  const binary = findDesktopBinary(fakeRun(list, [paths.official], []), file => { ran.push(file); return 'codex-cli 0.200.0'; });
  assert.equal(binary, join(paths.official, 'Contents', 'Resources', 'codex'));
  assert.deepEqual(ran, [binary]);
});

test('SEC-268: a bundle whose app is signed but whose bundled CLI is not is rejected', t => {
  const { paths, list } = desktop(t, ['mixed']);
  const run = fakeRun(list, [paths.mixed], []);
  const partial = (file, args) => file === '/usr/bin/codesign' && !args[4].endsWith('.app') ? { status: 3 } : run(file, args);
  assert.throws(() => findDesktopBinary(partial, () => 'codex-cli 0.200.0'), error => error.code === 'codex_desktop_not_identified');
});
