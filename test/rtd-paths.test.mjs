import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/rtd';
import { resolveProjectPaths } from '../runtime/lib/project-paths.mjs';

const HEARTBEAT_NOW = 1_000_000;
const OK = async () => true;
const PASSING_PROBES = {
  ghAuth: OK,
  harnesses: async () => [],
  repoAccess: OK,
  freeBytes: async () => 10 * 1024 * 1024 * 1024,
  service: OK,
  config: async () => ({ values: {}, sources: {}, rejected: [] }),
  versionPin: async () => undefined,
};

test('doctor state-dir check probes the resolver stateDir under temp HOME/XDG/RTW_* env', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rtd-paths-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const env = {
    HOME: join(base, 'home'),
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
    XDG_STATE_HOME: join(base, 'xdg-state'),
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
  };
  const saved = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(env)) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  });
  Object.assign(process.env, env);

  const seen = [];
  await main(['doctor', '--workspace', repo], {
    platform: 'linux',
    env: {},
    cwd: base,
    now: HEARTBEAT_NOW,
    probes: {
      ghAuth: OK,
      harnesses: async () => [],
      repoAccess: OK,
      stateWritable: async (dir) => { seen.push(dir); return true; },
      freeBytes: async () => 10 * 1024 * 1024 * 1024,
      service: OK,
      heartbeat: async () => JSON.stringify({ writtenAt: HEARTBEAT_NOW }),
      config: async () => ({ values: {}, sources: {}, rejected: [] }),
      versionPin: async () => undefined,
      coreDoctor: async () => ({ status: 0, stdout: '' }),
    },
    stdout: { write() {} },
    stderr: { write() {} },
  });

  const expected = (await resolveProjectPaths({ workspace: repo, env, home: env.HOME })).stateDir;
  assert.deepEqual(seen, [expected]);
  assert.notEqual(expected, join(repo, '.roundtable', 'state'));
});

test('a non-git legacy workspace with a fresh heartbeat passes state-dir and heartbeat', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rtd-nongit-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(repo, '.roundtable', 'state', 'heartbeat.json'), JSON.stringify({ writtenAt: Date.now() }));
  const out = [];
  await main(['doctor', '--json', '--workspace', repo], {
    platform: 'linux',
    env: {},
    cwd: repo,
    now: Date.now(),
    probes: { ...PASSING_PROBES },
    stdout: { write: (s) => out.push(s) },
    stderr: { write() {} },
  });
  const checks = Object.fromEntries(JSON.parse(out.join('')).checks.map((c) => [c.name, c.ok]));
  assert.equal(checks['state-dir'], true);
  assert.equal(checks.heartbeat, true);
});

test('rtd doctor appends the shared core LAYOUT, LAYER, HARNESS and STATE lines from a real child run', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rtd-core-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const env = {
    PATH: process.env.PATH,
    HOME: join(base, 'home'),
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
    XDG_STATE_HOME: join(base, 'xdg-state'),
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
  };
  const out = [];
  await main(['doctor', '--workspace', repo], {
    platform: 'linux',
    env,
    cwd: base,
    now: HEARTBEAT_NOW,
    probes: { ...PASSING_PROBES, heartbeat: async () => JSON.stringify({ writtenAt: HEARTBEAT_NOW }) },
    stdout: { write: (s) => out.push(s) },
    stderr: { write() {} },
  });
  const text = out.join('');
  for (const line of [/^LAYOUT external /m, /^LAYERS defaults < global < project < overlay$/m, /^LAYER global /m, /^LAYER project /m, /^LAYER overlay /m, /^HARNESS table=/m, /^STATE /m]) {
    assert.match(text, line);
  }
});
