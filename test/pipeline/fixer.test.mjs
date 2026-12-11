import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, reviewJournalId, runImplementerPullRequest } from '../../runtime/pipeline.ts';
import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';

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

const OLD_HEAD = 'abc111111111111111111111111111111111111';
const NEW_HEAD = 'def222222222222222222222222222222222222';

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-fixer-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-fixer-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-fixer-grok-'));
  const grokPath = join(grokBin, 'grok');
  writeFileSync(grokPath, '#!/bin/sh\nexit 0\n');
  chmodSync(grokPath, 0o755);
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

function roleResult(overrides) {
  return {
    runId: 'run-fixer-1',
    status: 'ok',
    verdict: null,
    head: NEW_HEAD,
    artifacts: [],
    evidence: [],
    usage: { input: 4, output: 5, parseOk: true },
    ...overrides,
  };
}

function seedReady(workspace, issueNumber) {
  const branch = issueBranchName(issueNumber);
  const inbox = openInbox(workspace);
  inbox.append({ id: `implementer:issue:${issueNumber}`, kind: 'implementer', body: { issue: issueNumber, branch } });
  inbox.markApplied(`implementer:issue:${issueNumber}`);
  inbox.append({
    id: `implementer:run:${issueNumber}`,
    kind: 'implementer_run',
    body: { issue: issueNumber, runId: 'run-impl', head: OLD_HEAD, usage: { input: 1, output: 1, parseOk: true } },
  });
  inbox.append({ id: `push:${branch}`, kind: 'push', body: { branch, issue: issueNumber } });
  inbox.markApplied(`push:${branch}`);
  inbox.append({ id: `pr:${branch}`, kind: 'pr', body: { branch, issue: issueNumber } });
  inbox.markApplied(`pr:${branch}`);
}

function harness(layout, issueNumber, { checks, fixerResult, acceptanceRounds = 3 }) {
  const branch = issueBranchName(issueNumber);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  mkdirSync(worktree, { recursive: true });
  const state = {
    headSha: OLD_HEAD,
    prompts: [],
    pushes: [],
    comments: [],
    labels: [],
    spawns: 0,
    checkedOut: [],
  };
  const spawn = (_command, args) => {
    state.spawns += 1;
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
      const promptAt = args.indexOf('--prompt-file');
      const prompt = readFileSync(args[promptAt + 1], 'utf8');
      state.prompts.push(prompt);
      const payload = mode === 'auto'
        ? roleResult({ runId: 'run-review-new', verdict: 'pass', head: state.headSha })
        : fixerResult(prompt);
      stdoutListeners.forEach((fn) => fn(Buffer.from(JSON.stringify(payload))));
      for (const fn of listeners.close) fn(payload.status === 'ok' ? 0 : 1, null);
    });
    return child;
  };
  const forge = {
    getIssue: async () => ({
      number: issueNumber,
      body: `Requirement: #80\nExpected: exit 0\nTest: test/pipeline/fixer.test.mjs\n\nChild ${issueNumber}`,
      labels: ['rt:go'],
    }),
    findPullRequestForBranch: async () => ({ number: 871, headSha: state.headSha }),
    createPullRequest: async () => ({ number: 871 }),
    addComment: async (_n, body) => { state.comments.push(body); },
    addLabels: async (_n, next) => { state.labels.push(...next); },
    listCheckRuns: async (head) => checks(head),
    getFailedCheckLog: async () => 'password=hunter2\nghp_THISISASECRETTOKEN\nAssertionError: expected green\n',
  };
  const git = {
    ensureWorktree: async () => worktree,
    checkoutHead: async (_wt, head) => { state.checkedOut.push(head); },
    pushBranch: async (b, wt) => {
      state.pushes.push({ branch: b, wt });
      state.headSha = NEW_HEAD;
    },
  };
  const settings = {
    ...SETTINGS,
    limits: { ...SETTINGS.limits, acceptanceRounds },
  };
  writeFileSync(join(layout.workspace, '.roundtable', 'settings.json'), JSON.stringify(settings));
  return {
    state,
    ctx: {
      ...layout,
      settings,
      forge,
      git,
      spawn,
      native: { run: async () => roleResult() },
    },
    branch,
  };
}

test('a completed failing required check runs the fixer, pushes, and reviews the new head', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 90;
  seedReady(layout.workspace, issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => roleResult({ runId: 'run-fixer-90' }),
  });

  await runImplementerPullRequest(ctx, issueNumber);

  assert.equal(state.spawns, 2);
  assert.match(state.prompts[0], /Required checks failed/);
  assert.match(state.prompts[0], /check/);
  assert.match(state.prompts[0], /AssertionError: expected green/);
  assert.doesNotMatch(state.prompts[0], /hunter2/);
  assert.doesNotMatch(state.prompts[0], /THISISASECRETTOKEN/);
  assert.equal(state.checkedOut[0], OLD_HEAD);
  assert.equal(state.pushes.length, 1);
  assert.equal(state.pushes[0].branch, issueBranchName(issueNumber));
  const inbox = openInbox(layout.workspace);
  const fixerRun = inbox.row('fixer:run:90:1');
  assert.equal(typeof fixerRun.body.runId, 'string');
  assert.ok(fixerRun.body.runId.length > 0);
  assert.notEqual(fixerRun.body.runId, 'run-impl');
  assert.equal(fixerRun.body.head, NEW_HEAD);
  const review = inbox.row(reviewJournalId(NEW_HEAD));
  assert.equal(review.body.verdict, 'pass');
  assert.equal(review.body.head, NEW_HEAD);
  assert.equal(state.comments.length, 0);
});

test('pending required checks do not start the fixer', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 91;
  seedReady(layout.workspace, issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    checks: () => [{ name: 'check', status: 'in_progress', conclusion: null, runId: '55' }],
    fixerResult: () => {
      throw new Error('fixer must not run');
    },
  });

  await runImplementerPullRequest(ctx, issueNumber);

  assert.equal(state.spawns, 1);
  assert.equal(state.prompts.length, 1);
  assert.match(state.prompts[0], /Review the open pull request/);
  assert.equal(state.pushes.length, 0);
  assert.ok(openInbox(layout.workspace).row(reviewJournalId(OLD_HEAD)));
});

test('fixer rounds stop at acceptanceRounds and label rt:blocked once', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 92;
  seedReady(layout.workspace, issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    acceptanceRounds: 1,
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => roleResult({ status: 'error', verdict: null, head: null, runId: 'run-fixer-fail' }),
  });

  await runImplementerPullRequest(ctx, issueNumber);
  const inbox = openInbox(layout.workspace);
  assert.equal(state.spawns, 1);
  assert.equal(inbox.row('fixer:fail:92:1').body.status, 'error');
  assert.equal(inbox.row('fixer:fail:92:1').body.head, OLD_HEAD);
  assert.ok(inbox.row('block:fixer:92'));
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0], /rt:blocked/);
  assert.deepEqual(state.labels, ['rt:blocked']);
  assert.equal(inbox.row(reviewJournalId(OLD_HEAD)), undefined);

  await runImplementerPullRequest(ctx, issueNumber);
  assert.equal(state.spawns, 1);
  assert.equal(state.comments.length, 1);
});

test('fixer prompt redacts secrets and sensitive paths from persisted lastFailure.excerpt', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-fixer-redact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const state = emptyState(1);
  const config = defaultProjectConfig();
  config.checkCommand = '';
  config.lanes = 1;
  config.maxFixRounds = 2;
  config.requiredChecks = ['ci'];
  config.sensitivePaths = ['.env'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }

  const issue = {
    number: 93,
    title: 'Redact persisted failure',
    body: 'Fix safely.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-11T00:00:00.000Z',
  };
  state.lanes[0] = {
    ...state.lanes[0],
    issue: 93,
    title: issue.title,
    stage: 'fix',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-12-11T00:00:00.000Z',
    pr: null,
    head: OLD_HEAD,
    reviewedHead: null,
    lastFailure: {
      stage: 'local-check',
      kind: 'local-check',
      excerpt: `AssertionError: failed check\n${'ghp_'}SECRETTOKEN999\ndiff --git a/.env b/.env\n+SECRET_KEY=hunter2\n`,
      head: OLD_HEAD,
      at: '2026-12-11T00:00:00.000Z',
    },
  };

  const prompts = [];
  let openedPull = false;
  const forge = {
    async listIssues() { return [issue]; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() {
      if (!openedPull) return null;
      return { number: 94, branch: 'rt/93', headSha: NEW_HEAD, merged: false, body: 'Closes #93\n' };
    },
    async openPull() { openedPull = true; return { number: 94 }; },
    async checks() { return [{ name: 'ci', status: 'queued', conclusion: null, runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };
  const git = {
    async ensureWorktree() { return root; },
    async head() { return NEW_HEAD; },
    async ahead() { return true; },
    async changedFiles() { return []; },
    async commitAll() { return NEW_HEAD; },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: NEW_HEAD }; },
  };
  const spawn = (_command, _args, options = {}) => {
    prompts.push(options.env.ROUNDTABLE_PROMPT);
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on() {} },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      handle.onOut?.(Buffer.from(JSON.stringify(roleResult({ verdict: null }))));
      handle.onClose?.(0, null);
    });
    return handle;
  };

  await runLaneCycle({ config, forge, git, spawn, state, save: async () => {} });

  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /AssertionError: failed check/);
  assert.doesNotMatch(prompts[0], /hunter2/);
  assert.doesNotMatch(prompts[0], new RegExp(`${'ghp_'}SECRETTOKEN999`));
});
