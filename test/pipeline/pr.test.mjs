import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, runImplementerPullRequest, runLoop, spawnChildEnv } from '../../runtime/pipeline.ts';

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
  },
  merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [] },
  upgrade: { follow: false },
};

const validResult = {
  runId: 'run-pr-1',
  status: 'ok',
  verdict: null,
  head: 'deadbeef',
  artifacts: [],
  evidence: [],
  usage: { input: 1, output: 2, parseOk: true },
};

function admittedBody(issueNumber, parentNumber) {
  return `Requirement: #${parentNumber}\nExpected: exit 0\nTest: test/pipeline/pr.test.mjs\n\nChild ${issueNumber}`;
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-pr-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-pr-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-pr-grok-'));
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

function mockSpawn(handler, { captureEnv = false } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const stderrListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: (event, fn) => { if (event === 'data') stderrListeners.push(fn); } },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() {},
    };
    queueMicrotask(async () => {
      try {
        const result = await handler({
          command,
          args,
          options,
          emitStdout: (text) => stdoutListeners.forEach((fn) => fn(Buffer.from(text))),
          emitStderr: (text) => stderrListeners.forEach((fn) => fn(Buffer.from(text))),
        });
        for (const fn of listeners.close) fn(result?.code ?? 0, null);
      } catch (err) {
        for (const fn of listeners.error) fn(err);
      }
    });
    return child;
  };
  return { spawn, calls };
}

function makeHarness(layout, issueNumber, parentNumber) {
  const branch = issueBranchName(issueNumber);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  const state = {
    issueNumber,
    branch,
    worktree,
    roleRuns: 0,
    pushes: 0,
    pullRequests: [],
    worktreeEnsures: 0,
    issues: new Map([
      [issueNumber, { number: issueNumber, body: admittedBody(issueNumber, parentNumber), labels: ['rt:go'] }],
      [parentNumber, { number: parentNumber, body: 'Requirement root', labels: ['rt:requirement'] }],
    ]),
  };

  const { spawn, calls } = mockSpawn(async (ctx) => {
    state.roleRuns += 1;
    ctx.emitStdout(JSON.stringify(validResult));
    return { code: 0 };
  });

  const forge = {
    listOpenIssues: async () => [...state.issues.values()],
    getIssue: async (n) => state.issues.get(n) ?? null,
    addComment: async () => {},
    findPullRequestForBranch: async (headRef) => {
      return state.pullRequests.find((pr) => pr.branch === headRef) ?? null;
    },
    createPullRequest: async ({ branch, title, body }) => {
      const existing = await forge.findPullRequestForBranch(branch);
      if (existing) return existing;
      const pr = { number: 1000 + state.pullRequests.length + 1, branch, title, body };
      state.pullRequests.push(pr);
      return pr;
    },
  };

  const git = {
    ensureWorktree: async () => {
      state.worktreeEnsures += 1;
      mkdirSync(worktree, { recursive: true });
      return worktree;
    },
    pushBranch: async (b, wt) => {
      assert.equal(b, branch);
      assert.equal(wt, worktree);
      state.pushes += 1;
    },
  };

  const parentEnv = {
    PATH: layout.pathEntries[0],
    HOME: '/tmp',
    GH_TOKEN: 'secret',
    GITHUB_TOKEN: 'secret',
    GITLAB_TOKEN: 'secret',
    GH_HOST: 'example.invalid',
    SAFE_VAR: 'ok',
  };

  return { state, forge, git, spawn, calls, parentEnv, branch };
}

async function primeClaim(workspace, issueNumber) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${issueNumber}`, kind: 'claim', body: { issue: issueNumber } });
}

test('spawnChildEnv removes GitHub and hosting token variables', () => {
  const env = {
    PATH: '/bin',
    HOME: '/h',
    GH_TOKEN: 'a',
    GITHUB_TOKEN: 'b',
    GH_ENTERPRISE_TOKEN: 'c',
    GITHUB_ENTERPRISE_TOKEN: 'd',
    GH_HOST: 'x',
    GH_CONFIG_DIR: '/cfg',
    GITLAB_TOKEN: 'e',
    KEEP: 'yes',
  };
  const child = spawnChildEnv(env);
  assert.equal(child.PATH, '/bin');
  assert.equal(child.HOME, '/h');
  assert.equal(child.KEEP, 'yes');
  for (const key of Object.keys(env)) {
    if (key === 'PATH' || key === 'HOME' || key === 'KEEP') continue;
    assert.equal(child[key], undefined, `unexpected child env key ${key}`);
  }
});

test('one implementer cycle opens one pull request', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 44, 43);
  await primeClaim(layout.workspace, 44);

  await runLoop({
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
    usagePercent: async () => 0,
  });

  assert.equal(harness.state.roleRuns, 1);
  assert.equal(harness.state.pushes, 1);
  assert.equal(harness.state.pullRequests.length, 1);
  assert.equal(harness.state.pullRequests[0].body, 'Closes #44');
  assert.equal(harness.state.pullRequests[0].branch, harness.branch);

  const inbox = openInbox(layout.workspace);
  for (const id of [
    `worktree:issue:44`,
    'implementer:issue:44',
    `push:${harness.branch}`,
    `pr:${harness.branch}`,
  ]) {
    assert.ok(inbox.row(id), id);
    assert.equal(inbox.applied(id), true, id);
  }
});

test('grok spawn receives a scrubbed child environment', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 50, 49);
  await primeClaim(layout.workspace, 50);

  await runLoop({
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
    usagePercent: async () => 0,
  });

  assert.equal(harness.calls.length, 1);
  const env = harness.calls[0].options.env ?? {};
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR']) {
    assert.equal(env[key], undefined, key);
  }
  assert.equal(env.SAFE_VAR, 'ok');
});

test('after push without PR, restart opens one PR and does not run the model again', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 60, 59);
  const inbox = openInbox(layout.workspace);
  const branch = harness.branch;

  inbox.append({ id: 'claim:issue:60', kind: 'claim', body: { issue: 60 } });
  inbox.append({ id: 'worktree:issue:60', kind: 'worktree', body: { issue: 60, branch } });
  inbox.markApplied('worktree:issue:60');
  inbox.append({ id: 'implementer:issue:60', kind: 'implementer', body: { issue: 60, branch } });
  inbox.markApplied('implementer:issue:60');
  inbox.append({ id: `push:${branch}`, kind: 'push', body: { branch, issue: 60 } });
  inbox.markApplied(`push:${branch}`);

  const resumeCtx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => { throw new Error('model must not run'); } },
    parentEnv: harness.parentEnv,
  };

  await runImplementerPullRequest(resumeCtx, 60);

  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.pullRequests.length, 1);
  assert.equal(openInbox(layout.workspace).applied(`pr:${branch}`), true);

  await runImplementerPullRequest(resumeCtx, 60);

  assert.equal(harness.state.pullRequests.length, 1);
  assert.equal(harness.state.roleRuns, 0);
});