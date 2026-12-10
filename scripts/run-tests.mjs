import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function testArgv(env) {
  const n = env.RT_TEST_CONCURRENCY;
  if (!n) return ['--test'];
  if (!/^[1-9]\d*$/.test(n)) throw new Error(`RT_TEST_CONCURRENCY must be a positive integer, got "${n}"`);
  return [`--test-concurrency=${n}`, '--test'];
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = await mkdtemp(join(tmpdir(), 'rt-test-'));
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { mode: 0o700 });
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('RT_NOTIFY_WEBHOOK_'))),
    RTW_STATE_DIR: stateDir,
    XDG_STATE_HOME: join(root, 'xdg'),
    TMPDIR: root,
  };
  try {
    const tests = spawnSync(process.execPath, testArgv(process.env), { stdio: 'inherit', env });
    const status = tests.status ?? 1;
    if (status !== 0) process.exitCode = status;
    else {
      const check = spawnSync(process.execPath, ['scripts/check.mjs'], { stdio: 'inherit', env });
      process.exitCode = check.status ?? 1;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
