import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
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
import {
  CURRENT_LINK,
  PACKAGE_BIN,
  readActiveSha,
  readPreviousSha,
} from '../../runtime/upgrade.ts';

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

test('launchd plist starts with node, sets PATH, logs, supervisor env, and keep-alive', () => {
  const nodePath = process.execPath;
  const releases = '/opt/pins';
  const workspace = '/ws';
  const plist = renderLaunchdPlist({ workspace, releasesRoot: releases, nodePath });
  const entry = `${releases}/current/${PACKAGE_BIN}`;
  const argsBlock = plist.split('<key>ProgramArguments</key>')[1].split('</array>')[0];
  assert.ok(argsBlock.includes(`<string>${nodePath}</string>`));
  assert.ok(argsBlock.includes(`<string>${entry}</string>`));
  assert.match(plist, /<key>PATH<\/key>\s*<string>[^<]+\/usr\/local\/bin:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin<\/string>/);
  const pathLine = plist.match(/<key>PATH<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? '';
  assert.ok(pathLine.split(':').includes('/opt/homebrew/bin'));
  assert.ok(pathLine.includes('/.local/bin'));
  assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/ws\/\.roundtable\/state\/launchd\.out\.log<\/string>/);
  assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>\/ws\/\.roundtable\/state\/launchd\.err\.log<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>720<\/integer>/);
  assert.match(plist, /<key>ROUNDTABLE_SUPERVISOR<\/key>\s*<string>launchd<\/string>/);
});

test('launchd plist PATH keeps grok/gh dirs, expanded local bin, and deduplicates', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-cli-plist-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nodeDir = join(root, 'cellar', 'bin');
  const grokDir = join(root, 'grok-bin');
  const ghDir = join(root, 'gh-bin');
  const otherDir = join(root, 'other-bin');
  const homeDir = join(root, 'home');
  const localBin = join(homeDir, '.local', 'bin');
  for (const d of [nodeDir, grokDir, ghDir, otherDir, localBin]) {
    mkdirSync(d, { recursive: true });
  }
  const grokFile = join(grokDir, 'grok');
  const ghFile = join(ghDir, 'gh');
  const nonExecGrok = join(otherDir, 'grok');
  writeFileSync(grokFile, '#!/bin/sh\nexit 0\n');
  chmodSync(grokFile, 0o755);
  writeFileSync(ghFile, '#!/bin/sh\nexit 0\n');
  chmodSync(ghFile, 0o755);
  writeFileSync(nonExecGrok, '#!/bin/sh\nexit 0\n');
  chmodSync(nonExecGrok, 0o644);

  const plist = renderLaunchdPlist({
    workspace: '/ws',
    releasesRoot: '/opt/pins',
    nodePath: join(nodeDir, 'node'),
    home: homeDir,
    env: {
      PATH: [otherDir, grokDir, nodeDir, ghDir, grokDir].join(':'),
    },
  });
  const pathLine = plist.match(/<key>PATH<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
  assert.ok(pathLine);
  assert.equal(
    pathLine,
    [
      nodeDir,
      grokDir,
      ghDir,
      localBin,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':'),
  );
  assert.ok(!pathLine.includes('~'));
});

test('launchd-plist CLI command uses env PATH and falls back when HOME is empty', async (t) => {
  const layout = pinLayout(t);
  const root = mkdtempSync(join(tmpdir(), 'rt-cli-cmd-plist-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grokDir = join(root, 'grok-bin');
  mkdirSync(grokDir, { recursive: true });
  const grokFile = join(grokDir, 'grok');
  writeFileSync(grokFile, '#!/bin/sh\nexit 0\n');
  chmodSync(grokFile, 0o755);

  let out = '';
  const code = await main(['launchd-plist', '--workspace', layout.workspace], {
    env: { PATH: grokDir, HOME: '' },
    stdout: { write: (text) => { out += text; } },
  });
  assert.equal(code, 0);
  const pathLine = out.match(/<key>PATH<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? '';
  const dirs = pathLine.split(':');
  assert.ok(dirs.includes(grokDir));
  assert.ok(dirs.includes(join(homedir(), '.local', 'bin')));
  assert.match(out, /<key>StandardOutPath<\/key>\s*<string>[^<]+\/\.roundtable\/state\/launchd\.out\.log<\/string>/);
  assert.match(out, /<key>StandardErrorPath<\/key>\s*<string>[^<]+\/\.roundtable\/state\/launchd\.err\.log<\/string>/);
});

test('launchd supervisor turns config refusal into exit 78 and a refused marker', async (t) => {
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
  assert.equal(code, CONFIG_REFUSAL);
  const marker = readFileSync(refusedMarkerPath(layout.workspace), 'utf8');
  assert.match(marker, /empty end-to-end command/);
});

test('install extracts a pin, updates active previous and current, and repeat is a no-op', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rt-install-repo-'));
  const releases = mkdtempSync(join(tmpdir(), 'rt-install-rel-'));
  gitInit(repo);
  writeFileSync(join(repo, 'marker.txt'), 'v1\n');
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'add marker'], { cwd: repo });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(join(repo, 'marker.txt'), 'v2\n');
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'v2'], { cwd: repo });
  const sha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(releases, { recursive: true, force: true });
  });
  const stdout = { write: () => {} };
  assert.equal(await main(['install', '--sha', sha, '--repo', repo, '--releases', releases], { stdout }), 0);
  assert.equal(readFileSync(join(releases, sha, 'marker.txt'), 'utf8'), 'v1\n');
  assert.equal(await readActiveSha(releases), sha);
  assert.equal(readlinkSync(join(releases, CURRENT_LINK)), sha);
  assert.equal(await main(['install', '--sha', sha2, '--repo', repo, '--releases', releases], { stdout }), 0);
  assert.equal(await readActiveSha(releases), sha2);
  assert.equal(await readPreviousSha(releases), sha);
  assert.equal(readlinkSync(join(releases, CURRENT_LINK)), sha2);
  assert.equal(await main(['install', '--sha', sha2, '--repo', repo, '--releases', releases], { stdout }), 0);
});

test('init flags seed e2e command and required checks', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-init-flags-'));
  gitInit(workspace);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const code = await main([
    'init',
    '--workspace', workspace,
    '--e2e-command', 'node scripts/run-tests.mjs',
    '--required-check', 'ci',
    '--required-check', 'e2e',
  ], { stdout: { write: () => {} } });
  assert.equal(code, 0);
  const settings = JSON.parse(readFileSync(join(workspace, '.roundtable', 'settings.json'), 'utf8'));
  assert.equal(settings.e2e.command, 'node scripts/run-tests.mjs');
  assert.deepEqual(settings.merge.requiredChecks, ['ci', 'e2e']);
});

test('launchd run records a start even when context build throws', async (t) => {
  const layout = pinLayout(t);
  const code = await main(['run', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: {
      ...process.env,
      ROUNDTABLE_SUPERVISOR: 'launchd',
      PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}`,
    },
    resolveProductionClients: async () => {
      throw new Error('context build failed');
    },
    stderr: { write: () => {} },
  });
  assert.equal(code, 1);
  const starts = readFileSync(join(layout.workspace, '.roundtable', 'state', 'starts.jsonl'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(starts.length, 1);
});

test('launchd run refusal exits non-zero and still records a supervised start', async (t) => {
  const layout = pinLayout(t);
  writeFileSync(
    join(layout.workspace, '.roundtable', 'settings.json'),
    JSON.stringify({ ...VALID_SETTINGS, e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' } }),
  );
  const code = await main(['run', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: {
      ...process.env,
      ROUNDTABLE_SUPERVISOR: 'launchd',
      PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}`,
    },
    stderr: { write: () => {} },
  });
  assert.equal(code, CONFIG_REFUSAL);
  assert.ok(existsSync(join(layout.workspace, '.roundtable', 'state', 'starts.jsonl')));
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
  assert.equal(settings.limits.maxTurns, 60);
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
  wrapped('grok', ['usage', '--json'], {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.cwd, '/project/root');
  assert.deepEqual(calls[0].args, ['usage', '--json']);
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