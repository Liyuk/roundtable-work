import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCodex, checkDisk, checkGhAuth, checkPi, exitsZero, runHostChecks } from '../runtime/lib/host-checks.mjs';

const LEGACY_CLI = fileURLToPath(new URL('../runtime/lib/cli.mjs', import.meta.url));
const GIB = 1024 ** 3;
const PI_SMOKE = 'pi -p --no-session --no-tools Reply with OK';

// A runner stub: every command succeeds except the ones whose "file args" text is listed in `failing`.
const runner = (...failing) => async (file, args) => !failing.includes([file, ...args].join(' '));
const statfs = (free) => async () => ({ bavail: free, bsize: 4096 });

test('gh auth passes on exit 0 and fails with a fix line otherwise', async () => {
  assert.equal((await checkGhAuth(runner())).ok, true);
  const fail = await checkGhAuth(runner('gh auth status'));
  assert.equal(fail.ok, false);
  assert.equal(fail.fix, 'run: gh auth login');
});

test('pi passes only when both the version and the model smoke test pass', async () => {
  assert.equal((await checkPi(runner())).ok, true);
  assert.equal((await checkPi(runner('pi --version'))).ok, false);
  assert.equal((await checkPi(runner(PI_SMOKE))).ok, false);
});

test('codex passes when its version command exits 0', async () => {
  assert.equal((await checkCodex(runner())).ok, true);
  assert.equal((await checkCodex(runner('codex --version'))).ok, false);
});

test('disk passes at or above 1 GiB free and fails below it', async () => {
  const enough = await checkDisk('/x', statfs(GIB / 4096));
  assert.equal(enough.ok, true);
  assert.match(enough.reason, /1\.00 GiB free/);
  const short = await checkDisk('/x', statfs(GIB / 4096 - 1));
  assert.equal(short.ok, false);
  assert.match(short.reason, /need 1 GiB/);
});

test('exitsZero is false for a command that is not on PATH', async () => {
  assert.equal(await exitsZero('rt-no-such-command-766', []), false);
});

test('runHostChecks reports the four checks in order', async () => {
  const results = await runHostChecks('/x', { run: runner('codex --version'), statfs: statfs(GIB / 4096) });
  assert.deepEqual(results.map((r) => [r.name, r.ok]), [['gh auth', true], ['pi', true], ['codex', false], ['disk', true]]);
});

async function sandbox(t, exitCodes) {
  const base = await mkdtemp(join(tmpdir(), 'rt-host-checks-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  await mkdir(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const bin = join(base, 'bin');
  await mkdir(bin);
  for (const name of ['gh', 'pi', 'codex']) await writeFile(join(bin, name), `#!/bin/sh\nexit ${exitCodes[name] ?? 0}\n`, { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: join(base, 'home'),
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
  };
  return { repo, env };
}

test('roundtable init prints PASS for every check and exits 0 when all pass', async (t) => {
  const s = await sandbox(t, {});
  const r = spawnSync(process.execPath, [LEGACY_CLI, 'init', '--repo', s.repo], { env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const name of ['gh auth', 'pi', 'codex', 'disk']) assert.match(r.stdout, new RegExp(`^PASS ${name}:`, 'm'));
});

test('roundtable init prints one fix line per failed check and exits 1 without echoing command output', async (t) => {
  const s = await sandbox(t, { gh: 1 });
  const r = spawnSync(process.execPath, [LEGACY_CLI, 'init', '--repo', s.repo], { env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL gh auth: gh auth status failed$/m);
  assert.match(r.stdout, /^  fix: run: gh auth login$/m);
  assert.match(r.stdout, /^PASS codex:/m);
});
