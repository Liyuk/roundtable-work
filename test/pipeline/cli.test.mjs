import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  CONFIG_REFUSAL,
  runLoop,
} from '../../runtime/pipeline.ts';
import {
  DEFAULT_SETTINGS,
  loadUnitTemplate,
  main,
  productionUsageSpawn,
  refusedMarkerPath,
  renderLaunchdPlist,
  renderSystemdUnit,
} from '../../runtime/cli.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const BIN = join(repoRoot, 'bin/roundtable.ts');

const VALID_SETTINGS = {
  ...DEFAULT_SETTINGS,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
  merge: { ...DEFAULT_SETTINGS.merge, requiredChecks: ['check'] },
};

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function installGrok() {
  const bin = mkdtempSync(join(tmpdir(), 'rt-cli-grok-'));
  const grok = join(bin, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  return bin;
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-cli-pin-'));
  gitInit(workspace);
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = installGrok();
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(VALID_SETTINGS));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

test('the v2 bin does not launch runtime/lib/cli.mjs', () => {
  const source = readFileSync(BIN, 'utf8');
  assert.doesNotMatch(source, /cli\.mjs/);
});

test('rendered systemd unit uses on-failure restart, hourly burst of five, and skips exit 78', async () => {
  const template = await loadUnitTemplate();
  const unit = renderSystemdUnit({ workspace: '/ws', entry: '/pin/bin/roundtable' }, template);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^StartLimitIntervalSec=3600$/m);
  assert.match(unit, /^StartLimitBurst=5$/m);
  assert.match(unit, /^RestartPreventExitStatus=78$/m);
});

test('launchd plist sets supervisor env, throttle 720, and keep-alive on failed exit', () => {
  const plist = renderLaunchdPlist({ workspace: '/ws', entry: '/pin/bin/roundtable' });
  assert.match(plist, /<key>KeepAlive<\/key>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>720<\/integer>/);
  assert.match(plist, /<key>ROUNDTABLE_SUPERVISOR<\/key>\s*<string>launchd<\/string>/);
});

test('launchd supervisor turns config refusal into exit 0 and a refused marker', async (t) => {
  const layout = pinLayout(t);
  writeFileSync(
    join(layout.workspace, '.roundtable', 'settings.json'),
    JSON.stringify({ ...VALID_SETTINGS, e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' } }),
  );
  const code = await main(['doctor', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: {
      ...process.env,
      ROUNDTABLE_SUPERVISOR: 'launchd',
      PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}`,
    },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  const marker = readFileSync(refusedMarkerPath(layout.workspace), 'utf8');
  assert.match(marker, /empty end-to-end command/);
});

test('doctor success removes a prior launchd refused marker', async (t) => {
  const layout = pinLayout(t);
  writeFileSync(refusedMarkerPath(layout.workspace), 'stale refusal\n');
  const stubClients = async () => ({
    forge: { listOpenIssues: async () => [], getIssue: async () => null, addComment: async () => {}, findPullRequestForBranch: async () => null, createPullRequest: async () => ({ number: 1 }) },
    git: { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} },
  });
  const code = await main(['doctor', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: { ...process.env, PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}` },
    resolveProductionClients: stubClients,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(existsSync(refusedMarkerPath(layout.workspace)), false);
});

test('init writes settings.json and an empty state directory', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-init-'));
  gitInit(workspace);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const stdout = { write: (text) => { logs.push(text); } };
  const logs = [];
  const code = await main(['init', '--workspace', workspace], { stdout });
  assert.equal(code, 0);
  const settings = JSON.parse(readFileSync(join(workspace, '.roundtable', 'settings.json'), 'utf8'));
  assert.equal(settings.version, 1);
  assert.ok(existsSync(join(workspace, '.roundtable', 'state')));
});

test('doctor no longer refuses for missing production client modules', async (t) => {
  const layout = pinLayout(t);
  const stderr = { write: (text) => { lines.push(text); } };
  const lines = [];
  const stubClients = async () => ({
    forge: { listOpenIssues: async () => [], getIssue: async () => null, addComment: async () => {}, findPullRequestForBranch: async () => null, createPullRequest: async () => ({ number: 1 }) },
    git: { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} },
  });
  const code = await main(['doctor', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: { ...process.env, PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}` },
    resolveProductionClients: stubClients,
    stderr,
  });
  assert.equal(code, 0);
  assert.doesNotMatch(lines.join(''), /missing v2 (forge|git) client/);
});

test('production usage spawn passes the project root as cwd', () => {
  const calls = [];
  const base = (command, args, options) => {
    calls.push({ command, args, options });
    return { on: () => {}, kill() {}, stdout: { on: () => {} } };
  };
  const wrapped = productionUsageSpawn('/project/root', base);
  wrapped('grok', ['usage', '--output-format', 'json'], {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.cwd, '/project/root');
  assert.deepEqual(calls[0].args, ['usage', '--output-format', 'json']);
});

test('run does not start the host scheduler or legacy rtd entry', async (t) => {
  const layout = pinLayout(t);
  const spawns = [];
  const forge = { listOpenIssues: async () => [], getIssue: async () => null, addComment: async () => {}, findPullRequestForBranch: async () => null, createPullRequest: async () => ({ number: 1 }) };
  const git = { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} };
  const spawnFn = (command, args, options) => {
    spawns.push({ command, args, options });
    if (command === 'grok' && args[0] === 'usage') {
      return {
        on(event, fn) {
          if (event === 'close') fn(0, null);
        },
        stdout: { on(event, fn) { if (event === 'data') fn(Buffer.from(JSON.stringify({ plan: { weeklyLimit: { percent: 1 } } }))); } },
        kill() {},
      };
    }
    throw new Error(`unexpected spawn ${command}`);
  };
  const code = await main(['run', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: { ...process.env, PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}` },
    runOnce: true,
    forge,
    git,
    spawnFn,
    runLoop,
  });
  assert.equal(code, 0);
  for (const call of spawns) {
    const text = [call.command, ...call.args].join(' ');
    assert.doesNotMatch(text, /rt-sched\.py|rt-work\.sh|rtd\.mjs|cli\.mjs/);
  }
  assert.ok(spawns.some((c) => c.command === 'grok' && c.args[0] === 'usage'));
  assert.equal(spawns.find((c) => c.command === 'grok' && c.args[0] === 'usage').options.cwd, layout.workspace);
});

test('status prints version, last journal record, and counters without spawning roles', async (t) => {
  const layout = pinLayout(t);
  const { openInbox } = await import('../../runtime/inbox.ts');
  const inbox = openInbox(layout.workspace);
  inbox.append({ id: 'poll:1', kind: 'poll', body: {} });
  const stdout = { write: (text) => { lines.push(text); } };
  const lines = [];
  const code = await main(['status', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    stdout,
  });
  assert.equal(code, 0);
  const out = lines.join('');
  assert.match(out, /^version: /m);
  assert.match(out, /^lastJournal: poll poll:1/m);
  assert.match(out, /merges per day:/);
  assert.match(out, /first-pass rate:/);
});

test('node runs the package bin and prints v2 usage', () => {
  const r = spawnSync(process.execPath, [BIN], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: roundtable/);
  assert.match(r.stderr, /\binit\b/);
  assert.match(r.stderr, /\bdoctor\b/);
  assert.match(r.stderr, /\brun\b/);
  assert.match(r.stderr, /\bstatus\b/);
});