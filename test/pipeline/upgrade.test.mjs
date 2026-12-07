import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { DEFAULT_SETTINGS } from '../../runtime/cli.ts';
import {
  candidateInstallDir,
  readActiveSha,
  readPreviousSha,
  releasesRootForEntry,
  resolvePinnedSha,
  runStartLimitRollback,
  runUpgradeOneShot,
  upgradeJournalId,
} from '../../runtime/upgrade.ts';

const VALID_SETTINGS = {
  ...DEFAULT_SETTINGS,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
  merge: { ...DEFAULT_SETTINGS.merge, requiredChecks: ['check'] },
};

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync(
    'git',
    ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'],
    { cwd: dir },
  );
}

function installGrok(binDir) {
  const grok = join(binDir, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  return binDir;
}

function pinTree(t, { currentSha, previousSha = null } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-up-ws-'));
  const grokBin = installGrok(mkdtempSync(join(tmpdir(), 'rt-up-grok-')));
  const releases = mkdtempSync(join(tmpdir(), 'rt-up-rel-'));
  const currentInstall = join(releases, currentSha);
  const entryPath = join(currentInstall, 'bin', 'roundtable');
  mkdirSync(join(currentInstall, 'bin'), { recursive: true });
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  writeFileSync(join(releases, 'active'), `${currentSha}\n`);
  if (previousSha) writeFileSync(join(releases, 'previous'), `${previousSha}\n`);
  gitInit(workspace);
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(
    join(workspace, '.roundtable', 'settings.json'),
    JSON.stringify({ ...VALID_SETTINGS, upgrade: { follow: true } }),
  );
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(releases, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, releases, grokBin, currentSha };
}

function forgeStub(state) {
  return {
    async defaultBranchHead() {
      return state.head;
    },
    async createIssue(input) {
      state.issues.push(input);
      return { number: state.issues.length + 8000 };
    },
    async listOpenIssues() { return []; },
    async getIssue() { return null; },
    async addComment() {},
    async findPullRequestForBranch() { return null; },
    async createPullRequest() { return { number: 1 }; },
  };
}

function hooksStub(state) {
  return {
    async installCandidate(sha, destDir) {
      state.installs.push({ sha, destDir });
      mkdirSync(join(destDir, 'bin'), { recursive: true });
      writeFileSync(join(destDir, 'bin', 'roundtable'), '#!/usr/bin/env node\n');
      return { created: true };
    },
    async runDoctor() {
      if (state.doctorOk === false) throw new Error('doctor: refused');
    },
    async runSmoke() {
      if (state.smokeOk === false) throw new Error('smoke: prove failed');
    },
    async removeCandidate(destDir) {
      state.removed.push(destDir);
      rmSync(destDir, { recursive: true, force: true });
    },
    async restartUnit() {
      state.restarted = true;
    },
  };
}

test('a good candidate becomes the pointer only after doctor and smoke', async (t) => {
  const layout = pinTree(t, { currentSha: 'aaa1111', previousSha: 'zzz0000' });
  const state = { head: 'bbb2222', doctorOk: true, smokeOk: true, installs: [], removed: [], issues: [], restarted: false };
  const inbox = openInbox(layout.workspace);

  const order = [];
  const hooks = hooksStub(state);
  const origDoctor = hooks.runDoctor;
  hooks.runDoctor = async (...args) => { order.push('doctor'); return origDoctor(...args); };
  const origSmoke = hooks.runSmoke;
  hooks.runSmoke = async (...args) => { order.push('smoke'); return origSmoke(...args); };

  const outcome = await runUpgradeOneShot({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
    releasesRoot: layout.releases,
    pinnedSha: layout.currentSha,
    forge: forgeStub(state),
    hooks,
    inbox,
  });

  assert.equal(outcome, 'upgraded');
  assert.deepEqual(order, ['doctor', 'smoke']);
  assert.equal(await readActiveSha(layout.releases), 'bbb2222');
  assert.equal(await readPreviousSha(layout.releases), 'aaa1111');
  assert.equal(state.removed.length, 0);
  assert.equal(state.issues.length, 0);
  assert.equal(state.restarted, true);
  assert.ok(inbox.applied(upgradeJournalId('bbb2222')));
});

test('a bad candidate leaves the pointer, is removed, and one issue is posted', async (t) => {
  const layout = pinTree(t, { currentSha: 'aaa1111' });
  const state = { head: 'ccc3333', doctorOk: false, smokeOk: true, installs: [], removed: [], issues: [] };
  const dest = candidateInstallDir(layout.releases, 'ccc3333');

  const outcome = await runUpgradeOneShot({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
    releasesRoot: layout.releases,
    pinnedSha: layout.currentSha,
    forge: forgeStub(state),
    hooks: hooksStub(state),
  });

  assert.equal(outcome, 'failed');
  assert.equal(await readActiveSha(layout.releases), 'aaa1111');
  assert.equal(state.issues.length, 1);
  assert.match(state.issues[0].body, /doctor/i);
  assert.equal(state.removed.length, 1);
  assert.equal(state.removed[0], dest);
  await assert.rejects(access(dest), /ENOENT/);
});

test('exhausting the start limit on the new pin restores the previous pin and posts one issue', async (t) => {
  const layout = pinTree(t, { currentSha: 'newbad99', previousSha: 'good8888' });
  const state = { issues: [] };

  const rolled = await runStartLimitRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'newbad99',
    forge: forgeStub({ ...state, head: 'ignored' }),
  });

  assert.equal(rolled, true);
  assert.equal(await readActiveSha(layout.releases), 'good8888');
  assert.equal(state.issues.length, 1);
  assert.match(state.issues[0].title, /rolled back/i);

  const again = await runStartLimitRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'newbad99',
    forge: forgeStub({ ...state, head: 'ignored' }),
  });
  assert.equal(again, false);
  assert.equal(state.issues.length, 1);
});

test('releasesRootForEntry and resolvePinnedSha read the install layout', async (t) => {
  const layout = pinTree(t, { currentSha: 'sha12345' });
  const root = releasesRootForEntry(layout.entryPath);
  assert.equal(root, layout.releases);
  assert.equal(await resolvePinnedSha(layout.entryPath, root), 'sha12345');
});