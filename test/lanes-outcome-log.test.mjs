import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runLaneCycle } from '../runtime/lanes.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState, projectDir } from '../runtime/registry.ts';
import { readOutcomesJsonl } from '../scripts/rt-bench/sources.mjs';

function fakeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args, options });
    const answer = script(calls.at(-1));
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (answer.stderr) handle.onErr?.(Buffer.from(answer.stderr));
      if (answer.stdout) handle.onOut?.(Buffer.from(answer.stdout));
      handle.onClose?.(answer.code ?? 0, null);
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

function roleOutcome(overrides = {}) {
  return {
    runId: 'r-review',
    status: 'ok',
    verdict: 'reject',
    head: null,
    artifacts: [],
    evidence: ['runtime/lanes.ts:1208 missing check'],
    usage: { input: 1, output: 1, parseOk: true },
    ...overrides,
  };
}

function makeConfig() {
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = 'node -e "process.exit(0)"';
  config.lanes = 1;
  config.maxFixRounds = 2;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

function setupReviewReject(t, { issueNumber = 1081, prNumber = 2001, evidence = ['   ', 'runtime/lanes.ts:1208 missing guard\nextra details', 'second line'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rt-lanes-outcome-wt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const t0 = Date.parse('2026-12-12T17:00:00.000Z');
  const state = emptyState(1);
  state.usageCheckedAt = new Date(t0).toISOString();
  state.usageCache = null;

  const issue = {
    number: issueNumber,
    title: 'Emit outcome rework event',
    body: 'Verify outcomes.jsonl rework logging.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-12T00:00:00.000Z',
  };
  const pr = {
    number: prNumber,
    branch: `rt/${issueNumber}`,
    headSha: 'sha-head-1',
    merged: false,
    body: `Closes #${issueNumber}\n`,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
  };

  state.lanes[0] = {
    ...state.lanes[0],
    issue: issueNumber,
    title: issue.title,
    stage: 'review',
    fixRound: 0,
    failedRounds: 0,
    startedAt: new Date(t0).toISOString(),
    pr: prNumber,
    head: 'sha-head-1',
    reviewedHead: null,
  };

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull(branch) { return branch === `rt/${issueNumber}` ? pr : null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return 'diff --git a/runtime/lanes.ts b/runtime/lanes.ts\n+ok\n'; },
  };

  const git = {
    async ensureWorktree() { return root; },
    async head() { return pr.headSha; },
    async ahead() { return true; },
    async changedFiles() { return ['runtime/lanes.ts']; },
    async commitAll() { return pr.headSha; },
    async diff() { return 'diff --git a/runtime/lanes.ts b/runtime/lanes.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: pr.headSha }; },
  };

  const spawn = fakeSpawn((call) => {
    if (call.command !== 'fake-harness') return { code: 0, stdout: '' };
    const env = call.options.env ?? {};
    if (env.SOLOSTEWARD_ROLE === 'reviewer') {
      const reviewCount = spawn.calls.filter(
        (c) => c.command === 'fake-harness' && c.options.env?.SOLOSTEWARD_ROLE === 'reviewer',
      ).length;
      if (reviewCount === 1) {
        return { code: 0, stdout: JSON.stringify(roleOutcome({ runId: 'rev-1', verdict: 'reject', evidence })) };
      }
      return { code: 0, stdout: JSON.stringify(roleOutcome({ runId: 'rev-2', verdict: 'pass', evidence: ['runtime/lanes.ts:1208 guard added'] })) };
    }
    if (env.SOLOSTEWARD_ROLE === 'fixer') {
      return { code: 0, stdout: JSON.stringify(roleOutcome({ runId: 'fix-1', verdict: 'pass', evidence: ['fixed'] })) };
    }
    throw new Error(`unexpected role: ${env.SOLOSTEWARD_ROLE}`);
  });

  return { state, t0, forge, git, spawn };
}

test('review-reject appends a rework row to state/outcomes.jsonl', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-outcome-ok-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const slug = 'acme__demo';
  const { state, t0, forge, git, spawn } = setupReviewReject(t);
  const saved = [];

  const result = await runLaneCycle({
    home,
    slug,
    config: makeConfig(),
    state,
    save: async () => { saved.push(structuredClone(state.lanes[0])); },
    now: () => t0,
    git,
    spawn,
    forge,
  });

  assert.deepEqual(result, { restart: false });
  const afterReview = saved.find((lane) => lane.stage === 'fix' && lane.lastFailure?.kind === 'review-reject');
  assert.ok(afterReview, 'expected review-reject to transition lane to fix');
  assert.equal(afterReview.fixRound, 1);
  assert.equal(afterReview.lastLog, 'review rejected');

  const outcomesPath = join(projectDir(home, slug), 'state', 'outcomes.jsonl');
  assert.equal(existsSync(outcomesPath), true);
  const { events, malformed } = readOutcomesJsonl(readFileSync(outcomesPath, 'utf8'));
  assert.equal(malformed, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].v, 1);
  assert.equal(events[0].pr, 2001);
  assert.equal(events[0].kind, 'rework');
  assert.equal(events[0].issue, 1081);
  assert.equal(events[0].reason, 'runtime/lanes.ts:1208 missing guard extra details');
  assert.equal(events[0].at, new Date(t0).toISOString());
});

test('outcomes.jsonl write failure does not abort the lane cycle', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-outcome-err-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const slug = 'acme__demo';
  const dir = projectDir(home, slug);
  mkdirSync(dir, { recursive: true });
  // Block state/ directory creation by placing a regular file there.
  writeFileSync(join(dir, 'state'), 'not a directory\n');

  const { state, t0, forge, git, spawn } = setupReviewReject(t, { issueNumber: 1082, prNumber: 2002 });
  const saved = [];

  const result = await runLaneCycle({
    home,
    slug,
    config: makeConfig(),
    state,
    save: async () => { saved.push(structuredClone(state.lanes[0])); },
    now: () => t0,
    git,
    spawn,
    forge,
  });

  assert.deepEqual(result, { restart: false });
  const afterReview = saved.find((lane) => lane.stage === 'fix' && lane.lastFailure?.kind === 'review-reject');
  assert.ok(afterReview, 'expected review-reject to transition lane to fix despite outcome log error');
  assert.equal(afterReview.fixRound, 1);
  assert.equal(afterReview.lastLog, 'review rejected');
});

test('review-reject handles omitted home or slug cleanly', async (t) => {
  const { state, t0, forge, git, spawn } = setupReviewReject(t, { issueNumber: 1083, prNumber: 2003 });
  const saved = [];

  const result = await runLaneCycle({
    config: makeConfig(),
    state,
    save: async () => { saved.push(structuredClone(state.lanes[0])); },
    now: () => t0,
    git,
    spawn,
    forge,
  });

  assert.deepEqual(result, { restart: false });
  const afterReview = saved.find((lane) => lane.stage === 'fix' && lane.lastFailure?.kind === 'review-reject');
  assert.ok(afterReview, 'expected review-reject to transition lane to fix when home/slug are omitted');
  assert.equal(afterReview.fixRound, 1);
  assert.equal(afterReview.lastLog, 'review rejected');
});
