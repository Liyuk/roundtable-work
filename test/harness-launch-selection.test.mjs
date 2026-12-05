// #709: the launch paths load the selected settings table (overlay > global > shipped) when no --config is given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main as chiefMain } from '../bin/rt-chief.mjs';
import { reviewMain } from '../scripts/rt-entry.mjs';
import { HARNESS_CONFIG } from '../runtime/lib/harness.mjs';
import { IN_REPO_DIR } from '../runtime/lib/project-paths.mjs';

// A valid table whose reviewer dispatches to the pi harness. The shipped table has no roles, so reviewer is native there.
const dispatchTable = async (file) => {
  const config = JSON.parse(await readFile(HARNESS_CONFIG, 'utf8'));
  config.roles = { reviewer: { mode: 'dispatch', harness: 'pi', family: 'haiku', model: 'model-global' }, chief: { mode: 'dispatch', harness: 'pi', family: 'sonnet', model: 'model-global' } };
  await writeFile(file, JSON.stringify(config));
};

const fixture = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rt709-launch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const cfg = join(dir, 'cfg');
  const bin = join(dir, 'bin');
  await mkdir(repo);
  await mkdir(bin);
  await writeFile(join(bin, 'pi'), '');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  return { repo, cfg, env: { RTW_CONFIG_DIR: cfg, PATH: bin, XDG_STATE_HOME: join(dir, 'state') } };
};

const silent = () => ({ write() {} });
const fakeSpawn = (calls) => (command, args) => {
  calls.push(command);
  const child = new EventEmitter();
  setImmediate(() => child.emit('exit', 0));
  return child;
};

test('rt-entry: the global table is selected when no --config is given', async (t) => {
  const s = await fixture(t);
  await mkdir(s.cfg, { recursive: true });
  await dispatchTable(join(s.cfg, 'harness.json'));
  const calls = [];
  const code = await reviewMain(['--workspace', s.repo], { env: s.env, stderr: silent(), spawnFn: fakeSpawn(calls), git: async () => 'abc' });
  assert.equal(code, 0);
  assert.deepEqual(calls, ['pi']);
});

test('rt-entry: without a global or overlay table the shipped table is used (reviewer is native, refused)', async (t) => {
  const s = await fixture(t);
  const errors = [];
  const code = await reviewMain(['--workspace', s.repo], { env: s.env, stderr: { write: (m) => errors.push(m) }, spawnFn: fakeSpawn([]), git: async () => 'abc' });
  assert.equal(code, 1);
  assert.match(errors.join(''), /is native/);
});

test('rt-entry: an explicit --config still wins over the global table', async (t) => {
  const s = await fixture(t);
  await mkdir(s.cfg, { recursive: true });
  await dispatchTable(join(s.cfg, 'harness.json'));
  const explicit = join(s.cfg, '..', 'explicit.json');
  await writeFile(explicit, await readFile(HARNESS_CONFIG, 'utf8'));
  const code = await reviewMain(['--workspace', s.repo, '--config', explicit], { env: s.env, stderr: silent(), spawnFn: fakeSpawn([]), git: async () => 'abc' });
  assert.equal(code, 1, 'the explicit shipped-shaped file has a native reviewer and must be used, not the global table');
});

test('rt-entry: an in-repo .roundtable/harness.json is never read', async (t) => {
  const s = await fixture(t);
  await mkdir(join(s.repo, IN_REPO_DIR));
  await dispatchTable(join(s.repo, IN_REPO_DIR, 'harness.json'));
  const code = await reviewMain(['--workspace', s.repo], { env: s.env, stderr: silent(), spawnFn: fakeSpawn([]), git: async () => 'abc' });
  assert.equal(code, 1);
});

test('rt-chief: the global table is selected when deps.harnessConfig is not set', async (t) => {
  const s = await fixture(t);
  await mkdir(s.cfg, { recursive: true });
  await dispatchTable(join(s.cfg, 'harness.json'));
  const launched = [];
  const launch = async ({ model }) => { launched.push(model); return 0; };
  const code = await chiefMain(['start', '--workspace', s.repo], { env: s.env, stdout: silent(), stderr: silent(), launch, execute: async () => ({}) });
  assert.equal(code, 0);
  assert.deepEqual(launched, ['model-global']);
});

test('rt-chief: an in-repo .roundtable/harness.json is never read', async (t) => {
  const s = await fixture(t);
  await mkdir(join(s.repo, IN_REPO_DIR));
  await dispatchTable(join(s.repo, IN_REPO_DIR, 'harness.json'));
  const errors = [];
  const code = await chiefMain(['start', '--workspace', s.repo], { env: s.env, stdout: silent(), stderr: { write: (m) => errors.push(m) }, launch: async () => 0, execute: async () => ({}) });
  assert.equal(code, 1);
  assert.match(errors.join(''), /is native/);
});

test('rt-chief: a workspace that is not a git repo falls back to the shipped table', async (t) => {
  const s = await fixture(t);
  const plain = join(s.cfg, '..', 'plain');
  await mkdir(plain);
  const errors = [];
  const code = await chiefMain(['start', '--workspace', plain], { env: s.env, stdout: silent(), stderr: { write: (m) => errors.push(m) }, launch: async () => 0, execute: async () => ({}) });
  assert.equal(code, 1);
  assert.match(errors.join(''), /is native/);
});
