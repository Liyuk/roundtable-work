import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { isPullMergeable, runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';

function makeHarness(onCall) {
  return (command, _args, options = {}) => {
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on() {} },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (command !== 'fake-harness') {
        handle.onOut?.(Buffer.from(''));
        handle.onClose?.(0, null);
        return;
      }
      const env = options.env ?? {};
      const role = env.SOLOSTEWARD_ROLE ?? '';
      const mode = env.SOLOSTEWARD_MODE ?? 'write';
      const prompt = env.SOLOSTEWARD_PROMPT ?? '';
      const issue = Number((prompt.match(/Issue #(\d+)/) ?? [])[1]);
      const reply = onCall({ role, mode, issue, model: env.SOLOSTEWARD_MODEL });
      handle.onOut?.(Buffer.from(JSON.stringify(reply)));
      handle.onClose?.(0, null);
    });
    return handle;
  };
}

function makeConfig() {
  const config = defaultProjectConfig();
  config.checkCommand = 'node -e "process.exit(0)"';
  config.lanes = 1;
  config.maxFixRounds = 2;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

test('isPullMergeable respects mergeable and mergeStateStatus when reported', () => {
  const base = { number: 1, branch: 'rt/1', headSha: 'sha1', merged: false, body: '' };
  assert.equal(isPullMergeable(base), true);
  assert.equal(isPullMergeable({ ...base, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }), true);
  assert.equal(isPullMergeable({ ...base, mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND' }), true);
  assert.equal(isPullMergeable({ ...base, mergeable: 'CONFLICTING' }), false);
  assert.equal(isPullMergeable({ ...base, mergeable: false }), false);
  assert.equal(isPullMergeable({ ...base, mergeStateStatus: 'DIRTY' }), false);
  assert.equal(isPullMergeable({ ...base, mergeStateStatus: 'UNSTABLE' }), false);
  assert.equal(isPullMergeable({ ...base, mergeStateStatus: 'DRAFT' }), false);
});

test('fixer failure short-circuits to review/merge when open PR is already CI-green and CLEAN', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-green-pr-'));
  const state = emptyState(1);
  const config = makeConfig();
  const issue = {
    number: 866,
    title: 'Already green PR',
    body: 'Fix the thing.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-08T00:00:00.000Z',
  };
  const pr = {
    number: 879,
    branch: 'rt/866',
    headSha: 'sha-green-1',
    merged: false,
    body: 'Closes #866\n',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
  };
  const comments = [];
  let ciGreen = false;

  // Lane is already in fix stage (round 1) with an open PR whose CI became green.
  state.lanes[0] = {
    ...state.lanes[0],
    issue: 866,
    title: issue.title,
    stage: 'fix',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-12-08T00:00:00.000Z',
    pr: null,
    head: 'sha-old-red',
    reviewedHead: null,
  };

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) { for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l); },
    async removeLabels(_n, labels) { issue.labels = issue.labels.filter((l) => !labels.includes(l)); },
    async comment(_n, body) { comments.push(body); },
    async listComments() { return []; },
    async findPull(branch) { return branch === 'rt/866' ? pr : null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks(sha) {
      // Initial reconcile sees old red sha or new green sha once fixer fails.
      const green = sha === 'sha-green-1' && ciGreen;
      return [{ name: 'ci', status: 'completed', conclusion: green ? 'success' : 'failure', runId: 'run-1' }];
    },
    async failedLog() { return 'transient failure'; },
    async merge(num) {
      assert.equal(num, 879);
      pr.merged = true;
      issue.state = 'closed';
    },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
  };

  const git = {
    async ensureWorktree() { return root; },
    async head() { return 'sha-green-1'; },
    async ahead() { return true; },
    async changedFiles() { return []; },
    async commitAll() { throw new Error('unexpected commitAll'); },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'sha-green-1' }; },
  };

  const spawn = makeHarness(({ role, mode }) => {
    if (role === 'fixer') {
      // Simulate CI becoming green on the open PR while fixer fails.
      ciGreen = true;
      return {
        runId: 'fix-fail-1',
        status: 'error',
        verdict: null,
        head: null,
        artifacts: [],
        evidence: ['fixer crashed'],
        usage: { input: 1, output: 0, parseOk: true },
      };
    }
    return {
      runId: `${role}-pass`,
      status: 'ok',
      verdict: mode === 'plan' ? 'pass' : null,
      head: null,
      artifacts: [],
      evidence: mode === 'plan' ? ['a.ts:1 checked'] : [],
      usage: { input: 1, output: 1, parseOk: true },
    };
  });

  await runLaneCycle({
    config,
    forge,
    git,
    spawn,
    state,
    save: async () => {},
  });

  assert.equal(issue.labels.includes('rt:blocked'), false);
  assert.equal(issue.labels.includes('rt:go'), true);
  assert.equal(pr.merged, true);
  assert.equal(comments.length, 0);
  rmSync(root, { recursive: true, force: true });
});

test('fixer failure blocks with rt:blocked when CI is still red', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-red-pr-'));
  const state = emptyState(1);
  const config = makeConfig();
  const issue = {
    number: 865,
    title: 'Still red PR',
    body: 'Fix the thing.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-08T00:00:00.000Z',
  };
  const pr = {
    number: 878,
    branch: 'rt/865',
    headSha: 'sha-red-1',
    merged: false,
    body: 'Closes #865\n',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'UNSTABLE',
  };
  const comments = [];

  state.lanes[0] = {
    ...state.lanes[0],
    issue: 865,
    title: issue.title,
    stage: 'fix',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-12-08T00:00:00.000Z',
    pr: 878,
    head: 'sha-red-1',
    reviewedHead: null,
  };

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) { for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l); },
    async removeLabels(_n, labels) { issue.labels = issue.labels.filter((l) => !labels.includes(l)); },
    async comment(_n, body) { comments.push(body); },
    async listComments() { return []; },
    async findPull(branch) { return branch === 'rt/865' ? pr : null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks() {
      return [{ name: 'ci', status: 'completed', conclusion: 'failure', runId: 'run-1' }];
    },
    async failedLog() { return 'test failed'; },
    async merge() { throw new Error('unexpected merge'); },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };

  const git = {
    async ensureWorktree() { return root; },
    async head() { return 'sha-red-1'; },
    async ahead() { return true; },
    async changedFiles() { return []; },
    async commitAll() { throw new Error('unexpected commitAll'); },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'sha-red-1' }; },
  };

  const spawn = makeHarness(() => ({
    runId: 'fix-fail-1',
    status: 'error',
    verdict: null,
    head: null,
    artifacts: [],
    evidence: ['fixer crashed'],
    usage: { input: 1, output: 0, parseOk: true },
  }));

  await runLaneCycle({
    config,
    forge,
    git,
    spawn,
    state,
    save: async () => {},
  });

  assert.equal(issue.labels.includes('ss:blocked'), true);
  assert.equal(issue.labels.includes('rt:go'), false);
  assert.equal(issue.labels.includes('rt:wip'), false);
  assert.equal(pr.merged, false);
  assert.match(comments[0], /fixer failed/);
  rmSync(root, { recursive: true, force: true });
});
