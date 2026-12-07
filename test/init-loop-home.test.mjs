import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigLayers } from '../runtime/lib/config-layers.mjs';
import { detectLimits, initLoopHome } from '../runtime/lib/init.mjs';
import { resolveProjectPaths } from '../runtime/lib/project-paths.mjs';

const LEGACY_CLI = fileURLToPath(new URL('../runtime/lib/cli.mjs', import.meta.url));
const GIB = 1024 ** 3;

async function sandbox(t) {
  const base = await mkdtemp(join(tmpdir(), 'rt-init-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  await mkdir(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  // Stub gh, pi and codex so the host checks never touch the real host; every stub exits 0.
  const bin = join(base, 'bin');
  await mkdir(bin);
  for (const name of ['gh', 'pi', 'codex']) await writeFile(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: join(base, 'home'),
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
  };
  const limitsFile = async () => join((await resolveProjectPaths({ workspace: repo, env, home: join(base, 'home') })).projectConfigDir, 'limits.json');
  return { base, repo, env, limitsFile };
}

const init = (s) => spawnSync(process.execPath, [LEGACY_CLI, 'init', '--repo', s.repo], { env: s.env, encoding: 'utf8' });

test('init on a fresh repo creates the loop home and a limits file with a detected worker count', async (t) => {
  const s = await sandbox(t);
  const r = init(s);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /not available/);
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: join(s.base, 'home') });
  for (const dir of [paths.stateDir, paths.logsDir, paths.ticketsDir, paths.memoryDir, paths.sessionsDir, paths.worktreesDir]) {
    assert.ok((await stat(dir)).isDirectory(), dir);
  }
  const project = JSON.parse(await readFile(join(paths.projectConfigDir, 'project.json'), 'utf8'));
  assert.equal(project.projectId, paths.projectId);
  const limits = JSON.parse(await readFile(await s.limitsFile(), 'utf8'));
  assert.deepEqual(Object.keys(limits), ['maxConcurrentWorkers', 'testConcurrency']);
  assert.ok(Number.isInteger(limits.maxConcurrentWorkers) && limits.maxConcurrentWorkers >= 1 && limits.maxConcurrentWorkers <= 8);
  assert.ok(Number.isInteger(limits.testConcurrency) && limits.testConcurrency >= 1);
  const config = await loadConfigLayers({ name: 'limits', workspace: s.repo, env: s.env, home: join(s.base, 'home') });
  assert.deepEqual(config.rejected, []);
  assert.equal(config.values.maxConcurrentWorkers, limits.maxConcurrentWorkers);
  assert.equal(config.values.testConcurrency, limits.testConcurrency);
});

test('a second init exits 0 and keeps user edits to the limits file byte-for-byte', async (t) => {
  const s = await sandbox(t);
  assert.equal(init(s).status, 0);
  const edited = '{\n  "maxConcurrentWorkers": 1\n}\n';
  await writeFile(await s.limitsFile(), edited);
  const r = init(s);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(await readFile(await s.limitsFile(), 'utf8'), edited);
});

test('init writes only numeric settings and paths, never secret-looking values', async (t) => {
  const s = await sandbox(t);
  assert.equal(init(s).status, 0);
  const text = await readFile(await s.limitsFile(), 'utf8');
  assert.doesNotMatch(text, /token|secret|key|password|https?:/i);
});

test('initLoopHome writes limits.json for a legacy-in-repo workspace with no project config dir', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.repo, '.roundtable', 'state'), { recursive: true });
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: join(s.base, 'home') });
  assert.equal(paths.layout, 'legacy-in-repo');
  const { written } = await initLoopHome(paths, () => ({ maxConcurrentWorkers: 1, testConcurrency: 1 }), async () => []);
  assert.deepEqual(JSON.parse(await readFile(await s.limitsFile(), 'utf8')), { maxConcurrentWorkers: 1, testConcurrency: 1 });
  assert.ok(written.includes(await s.limitsFile()));
});

test('detectLimits derives workers from CPUs and free memory, clamped to [1, the default cap]', () => {
  assert.deepEqual(detectLimits({ cpuCount: 1, freeBytes: 64 * GIB }), { maxConcurrentWorkers: 1, testConcurrency: 1 });
  assert.deepEqual(detectLimits({ cpuCount: 4, freeBytes: GIB }), { maxConcurrentWorkers: 1, testConcurrency: 2 });
  assert.deepEqual(detectLimits({ cpuCount: 8, freeBytes: 64 * GIB }), { maxConcurrentWorkers: 4, testConcurrency: 4 });
  assert.deepEqual(detectLimits({ cpuCount: 64, freeBytes: 512 * GIB }), { maxConcurrentWorkers: 8, testConcurrency: 8 });
});
