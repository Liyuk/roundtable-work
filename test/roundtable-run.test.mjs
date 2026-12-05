import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../runtime/lib/cli.mjs';
import { loopWorkspace } from '../runtime/lib/daemon-loop.mjs';

const RTD = fileURLToPath(new URL('../runtime/rtd.mjs', import.meta.url));

async function sandbox(t) {
  const base = await mkdtemp(join(realpathSync(tmpdir()), 'rt-run-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  const env = { PATH: process.env.PATH, HOME: join(base, 'home'), XDG_CONFIG_HOME: join(base, 'xdg-config'), RTW_CONFIG_DIR: join(base, 'cfg'), RTW_STATE_DIR: join(base, 'state') };
  return { base, repo, env };
}

// Runs `roundtable run` with a stub launcher that records the child argv instead of spawning rtd.
async function runWithStub(s, passthrough = []) {
  const calls = [];
  const stdout = { write: () => true };
  const stderr = { write: () => true };
  const launch = async (argv, opts) => { calls.push({ argv, opts }); return 7; };
  const code = await main(['run', '--repo', s.repo, '--', ...passthrough], { env: s.env, home: join(s.base, 'home'), stdout, stderr, launch });
  assert.equal(calls.length, 1);
  return { code, ...calls[0] };
}

const workRootOf = (argv) => argv[argv.indexOf('--work-root') + 1];

test('run on an external layout passes the anchor root itself as the work root', async (t) => {
  const s = await sandbox(t);
  const { code, argv } = await runWithStub(s);
  assert.equal(code, 7);
  assert.equal(argv[0], RTD);
  const workRoot = workRootOf(argv);
  assert.equal(dirname(workRoot), join(s.base, 'state', 'projects'));
  assert.equal(argv[1], '--work-root');
  assert.deepEqual(argv.slice(3), ['--anchor', '--repo-root', s.repo, '--github', '--loop']);
  // An external anchor is not a `.roundtable` directory: rtd takes it as its own workspace (marked by --anchor).
  assert.equal(loopWorkspace(workRoot), undefined);
});

test('run on a legacy-in-repo layout keeps <repo>/.roundtable as the work root', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.repo, '.roundtable', 'state'), { recursive: true });
  const { argv } = await runWithStub(s, ['--handler', 'h.mjs']);
  assert.equal(workRootOf(argv), join(s.repo, '.roundtable'));
  assert.deepEqual(argv.slice(1), ['--work-root', join(s.repo, '.roundtable'), '--github', '--loop', '--handler', 'h.mjs']);
});
