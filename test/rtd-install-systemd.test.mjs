import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { main } from '../bin/rtd';
import { resolveProjectPaths } from '../runtime/lib/project-paths.mjs';

const root = resolve(import.meta.dirname, '..');
const fixtures = join(root, 'test/fixtures/rtd-install');
const UNITS = ['rtd.service', 'rtd-watchdog.service', 'rtd-watchdog.timer'];
const MANIFEST = 'rtd-install.manifest.json';
const installArgs = (workspace) => [
  '--workspace', workspace,
  '--env-path', '/opt/example/rtd.env',
  '--handler', `${workspace}/handler.mjs`,
  '--providers', `${workspace}/providers.mjs`,
  '--routing', '/opt/example/routing.json',
  '--alert-issue', '1',
];
const INSTALL_ARGS = installArgs('/opt/example/workspace');
const HOME_PATH = /\/home\/|\/Users\/|\/root\//;
const IPV4 = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/;

// In-process: the CLI is driven via main(). A real child-process run is covered by the last test.
async function rtd(args, env = {}) {
  const out = [];
  const err = [];
  const status = await main(args, {
    platform: 'linux',
    env,
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
  });
  return { status, stdout: out.join(''), stderr: err.join('') };
}

function assertClean(text) {
  assert.doesNotMatch(text, HOME_PATH);
  assert.doesNotMatch(text, IPV4);
}

async function withUnitDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'rtd-test-'));
  try {
    await fn(join(dir, 'units'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('install writes the three units byte-identical to the fixtures', () => withUnitDir(async (unitDir) => {
  const r = await rtd(['install', ...INSTALL_ARGS, '--unit-dir', unitDir]);
  assert.equal(r.status, 0, r.stderr);
  assertClean(r.stdout);
  for (const name of UNITS) {
    const generated = await readFile(join(unitDir, name), 'utf8');
    assert.equal(generated, await readFile(join(fixtures, name), 'utf8'), name);
    assertClean(generated);
  }
  const manifest = JSON.parse(await readFile(join(unitDir, MANIFEST), 'utf8'));
  assert.deepEqual(manifest, { schemaVersion: 1, files: UNITS });
}));

test('install --dry-run writes no files and creates no target directory', () => withUnitDir(async (unitDir) => {
  const r = await rtd(['install', '--dry-run', ...INSTALL_ARGS, '--unit-dir', unitDir]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ExecStart=/);
  assertClean(r.stdout);
  await assert.rejects(access(unitDir), { code: 'ENOENT' });
}));

test('install --dry-run through the real CLI exits 0 and creates no unit dir', () => withUnitDir(async (unitDir) => {
  const r = spawnSync(process.execPath, [join(root, 'bin/rtd'), 'install', '--dry-run', ...INSTALL_ARGS, '--unit-dir', unitDir], { encoding: 'utf8' });
  if (process.platform === 'linux') {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ExecStart=/);
    assertClean(r.stdout);
  } else if (process.platform === 'darwin') {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /<key>ProgramArguments<\/key>/);
  } else {
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /not supported on/);
  }
  await assert.rejects(access(unitDir), { code: 'ENOENT' });
}));

test('uninstall removes only manifest-listed files and keeps user files', () => withUnitDir(async (unitDir) => {
  assert.equal((await rtd(['install', ...INSTALL_ARGS, '--unit-dir', unitDir])).status, 0);
  await writeFile(join(unitDir, 'user-note.txt'), 'keep me');
  const r = await rtd(['uninstall', '--unit-dir', unitDir]);
  assert.equal(r.status, 0, r.stderr);
  assertClean(r.stdout);
  assert.deepEqual(await readdir(unitDir), ['user-note.txt']);
  assert.equal(await readFile(join(unitDir, 'user-note.txt'), 'utf8'), 'keep me');
}));

test('external layout: the unit runs the external anchor, logs to logsDir, and never references the repo .roundtable', () => withUnitDir(async (unitDir) => {
  const iso = await mkdtemp(join(tmpdir(), 'rtd-iso-'));
  try {
    const repo = join(iso, 'example-repo');
    await mkdir(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const home = join(iso, 'home');
    const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(iso, 'config'), XDG_STATE_HOME: join(iso, 'state') };
    const paths = await resolveProjectPaths({ workspace: repo, env, home });
    assert.equal(paths.layout, 'external');
    const r = await rtd(['install', ...installArgs(repo), '--unit-dir', unitDir], env);
    assert.equal(r.status, 0, r.stderr);
    const generated = await readFile(join(unitDir, 'rtd.service'), 'utf8');
    assert.equal(generated.includes(join(repo, '.roundtable')), false);
    assert.ok(generated.includes(`ExecStart=/usr/bin/env node ${repo}/runtime/rtd.mjs --work-root ${paths.anchorRoot} --anchor --repo-root ${paths.repoRoot} --github `));
    assert.ok(generated.includes(`StandardOutput=append:${paths.logsDir}/rtd.out.log`));
    assert.ok(generated.includes(`StandardError=append:${paths.logsDir}/rtd.err.log`));
    await access(paths.logsDir);
  } finally {
    await rm(iso, { recursive: true, force: true });
  }
}));
