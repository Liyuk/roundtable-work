import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, runImplementerPullRequest } from '../../runtime/pipeline.ts';

const SETTINGS = {
  version: 1,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  limits: {
    usageCap: 100000,
    acceptanceRounds: 3,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 8,
    usagePausePercent: 90,
    implementerAttempts: 3,
  },
  merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['check'] },
  upgrade: { follow: false },
};

const HEAD = 'abc111111111111111111111111111111111111';

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-gen-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-gen-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-gen-grok-'));
  const grokPath = join(grokBin, 'grok');
  writeFileSync(grokPath, '#!/bin/sh\nexit 0\n');
  chmodSync(grokPath, 0o755);
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(SETTINGS));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

function harness(layout, issueNumber) {
  const branch = issueBranchName(issueNumber);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  const state = { resets: [], order: [] };
  const spawn = (_command, args) => {
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: () => {} },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() {},
    };
    queueMicrotask(() => {
      const modeAt = args.indexOf('--permission-mode');
      const mode = modeAt >= 0 ? args[modeAt + 1] : '';
      state.order.push(mode === 'auto' ? 'reviewer' : 'implementer');
      const payload = {
        runId: mode === 'auto' ? 'run-review' : 'run-impl',
        status: 'ok',
        verdict: mode === 'auto' ? 'pass' : null,
        head: HEAD,
        artifacts: [],
        evidence: [],
        usage: { input: 1, output: 1, parseOk: true },
      };
      stdoutListeners.forEach((fn) => fn(Buffer.from(JSON.stringify(payload))));
      for (const fn of listeners.close) fn(0, null);
    });
    return child;
  };
  const forge = {
    getIssue: async () => ({
      number: issueNumber,
      body: `Requirement: #1\nExpected: exit 0\nTest: test/pipeline/generation.test.mjs\n\nChild ${issueNumber}`,
      labels: ['rt:go'],
    }),
    findPullRequestForBranch: async () => null,
    createPullRequest: async () => {
      state.order.push('pr');
      return { number: 1 };
    },
    addComment: async () => {},
  };
  const git = {
    ensureWorktree: async () => {
      state.order.push('ensure');
      mkdirSync(worktree, { recursive: true });
      return worktree;
    },
    resetToDefaultHead: async (issue, branchName) => {
      state.resets.push({ issue, branch: branchName });
      state.order.push('reset');
      return worktree;
    },
    checkoutHead: async () => {},
    pushBranch: async () => { state.order.push('push'); },
  };
  return {
    state,
    ctx: {
      ...layout,
      settings: SETTINGS,
      forge,
      git,
      spawn,
      native: { run: async () => { throw new Error('native must not run'); } },
    },
    branch,
  };
}

test('generation 0 does not reset the issue branch', async (t) => {
  const layout = pinLayout(t);
  const { state, ctx, branch } = harness(layout, 93);
  await runImplementerPullRequest(ctx, 93);
  assert.deepEqual(state.resets, []);
  assert.equal(state.order[0], 'ensure');
  assert.ok(state.order.includes('implementer'));
  assert.ok(openInbox(layout.workspace).applied(`push:${branch}`));
  assert.equal(openInbox(layout.workspace).row(`worktree:reset:93:0`), undefined);
});

test('a new implementer generation resets the worktree onto origin/main once', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 94;
  const { state, ctx, branch } = harness(layout, issueNumber);
  const inbox = openInbox(layout.workspace);
  inbox.append({
    id: `implementer_reset:${issueNumber}:1`,
    kind: 'implementer_reset',
    body: { issue: issueNumber, generation: 1 },
  });

  await runImplementerPullRequest(ctx, issueNumber);
  assert.deepEqual(state.resets, [{ issue: issueNumber, branch }]);
  assert.ok(state.order.indexOf('reset') < state.order.indexOf('implementer'));
  const journal = openInbox(layout.workspace);
  assert.equal(journal.applied(`worktree:reset:${issueNumber}:1`), true);
  assert.equal(journal.applied(`push:${branch}:1`), true);
  assert.equal(journal.row(`push:${branch}`), undefined);

  const resets = state.resets.length;
  await runImplementerPullRequest(ctx, issueNumber);
  assert.equal(state.resets.length, resets);
});
