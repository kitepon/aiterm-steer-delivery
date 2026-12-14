// `npm test`の入口。既定はtestgateのorigin/main差分実行、TESTGATE_FULL=1か--full、またはtestgate不在なら全件。
// buildは別（npm run build）。
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ALL = 'test/*.test.mjs'; // quote付きglobを渡す。bareなtest/は渡さない

// 実行する命令を返す純関数。envは書き換えず、そのまま子へ渡す。
export function testPlan(argv, env, exists = existsSync, node = process.execPath) {
  const testgate = env.TESTGATE_BIN || '/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs';
  const full = env.TESTGATE_FULL === '1' || argv.includes('--full');
  if (!full && exists(testgate)) {
    return { command: node, args: [testgate, 'run', '--base', env.TESTGATE_BASE || 'origin/main', '--', node, '--test', ALL], env };
  }
  return { command: node, args: ['--test', ALL], env };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { command, args, env } = testPlan(process.argv.slice(2), process.env);
  const result = spawnSync(command, args, { stdio: 'inherit', env });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
