import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseHarnessStdout } from '../runtime/harness.ts';
import { runLaneCycle } from '../runtime/lanes.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState, projectDir } from '../runtime/registry.ts';
import { readOutcomesJsonl } from '../scripts/rt-bench/sources.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function roleOutcome(overrides = {}) {
  return {
    runId: '1091',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence: ['runtime/lanes.ts:1200 verified'],
    usage: { input: 10, output: 5, parseOk: true },
    ...overrides,
  };
}

function makeConfig() {
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = 'node -e "process.exit(0)"';
  config.lanes = 1;
  config.maxFixRounds = 3;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

function setupSelfReviewScenario(t, { issueNumber = 1091, prNumber = 2091, writerRunId = '1091', reviewOutcomes }) {
  const root = mkdtempSync(join(tmpdir(), 'rt-lanes-self-review-wt-'));
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-self-review-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const t0 = Date.parse('2026-12-12T22:00:00.000Z');
  const state = emptyState(1);
  state.usageCheckedAt = new Date(t0).toISOString();
  state.usageCache = null;

  const issue = {
    number: issueNumber,
    title: 'Prevent LLM runId collisions',
    body: 'Verify self-review retry and block handling.',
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
    writerRunId,
  };

  const addedLabels = [];
  const removedLabels = [];
  const comments = [];
  let mergedPr = null;

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_issue, labels) { addedLabels.push(...labels); },
    async removeLabels(_issue, labels) { removedLabels.push(...labels); },
    async comment(_issue, body) { comments.push(body); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull(branch) { return branch === `rt/${issueNumber}` ? pr : null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge(num) { mergedPr = num; },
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

  const calls = [];
  let reviewIdx = 0;
  const createHarness = () => ({
    name: 'fake',
    supportsJsonSchema: false,
    async run(request) {
      calls.push({ role: request.role });
      if (request.role === 'reviewer') {
        const result = reviewOutcomes[reviewIdx++] ?? reviewOutcomes.at(-1);
        return {
          result: roleOutcome(result),
          retryable: false,
          tokens: { input: 10, output: 5, thinking: 0, cacheRead: 0, total: 15 },
        };
      }
      throw new Error(`unexpected role call: ${request.role}`);
    },
  });

  const saved = [];
  const spawn = () => { throw new Error('unexpected spawn'); };

  return {
    home,
    slug: 'acme__demo',
    state,
    t0,
    forge,
    git,
    spawn,
    createHarness,
    saved,
    calls,
    addedLabels,
    removedLabels,
    comments,
    getMergedPr: () => mergedPr,
  };
}

test('parseHarnessStdout always overwrites LLM-echoed runId with a fresh UUID', () => {
  const echoed = roleOutcome({ runId: '1091' });
  const a = parseHarnessStdout(JSON.stringify(echoed), '');
  const b = parseHarnessStdout(JSON.stringify(echoed), '');
  assert.notEqual(a.result.runId, '1091');
  assert.notEqual(b.result.runId, '1091');
  assert.notEqual(a.result.runId, b.result.runId);
  assert.match(a.result.runId, UUID_RE);
  assert.match(b.result.runId, UUID_RE);

  const structured = parseHarnessStdout(JSON.stringify({ structured_output: echoed, usage: { input: 1, output: 2 } }), '');
  assert.notEqual(structured.result.runId, '1091');
  assert.match(structured.result.runId, UUID_RE);

  const nested = parseHarnessStdout(JSON.stringify({ response: JSON.stringify(echoed) }), '');
  assert.notEqual(nested.result.runId, '1091');
  assert.match(nested.result.runId, UUID_RE);
});

test('runLaneCycle retries review once when reviewer runId collides with writerRunId and merges on clean retry', async (t) => {
  const ctx = setupSelfReviewScenario(t, {
    writerRunId: '1091',
    reviewOutcomes: [
      { runId: '1091', verdict: 'pass', evidence: ['first attempt collided'] },
      { runId: 'fresh-review-uuid', verdict: 'pass', evidence: ['second attempt passed'] },
    ],
  });

  const result = await runLaneCycle({
    home: ctx.home,
    slug: ctx.slug,
    config: makeConfig(),
    state: ctx.state,
    save: async () => { ctx.saved.push(structuredClone(ctx.state.lanes[0])); },
    now: () => ctx.t0,
    git: ctx.git,
    spawn: ctx.spawn,
    forge: ctx.forge,
    createHarness: ctx.createHarness,
  });

  assert.deepEqual(result, { restart: false });
  assert.deepEqual(ctx.calls.map((c) => c.role), ['reviewer', 'reviewer']);
  assert.equal(ctx.getMergedPr(), 2091);
  assert.deepEqual(ctx.addedLabels, []);
  const outcomesPath = join(projectDir(ctx.home, ctx.slug), 'state', 'outcomes.jsonl');
  assert.equal(existsSync(outcomesPath), false);
});

test('runLaneCycle blocks with self-review on persistent runId collision without fixer rounds or rework telemetry', async (t) => {
  const ctx = setupSelfReviewScenario(t, {
    writerRunId: '1091',
    reviewOutcomes: [
      { runId: '1091', verdict: 'pass', evidence: ['first attempt collided'] },
      { runId: '1091', verdict: 'pass', evidence: ['second attempt also collided'] },
    ],
  });

  const result = await runLaneCycle({
    home: ctx.home,
    slug: ctx.slug,
    config: makeConfig(),
    state: ctx.state,
    save: async () => { ctx.saved.push(structuredClone(ctx.state.lanes[0])); },
    now: () => ctx.t0,
    git: ctx.git,
    spawn: ctx.spawn,
    forge: ctx.forge,
    createHarness: ctx.createHarness,
  });

  assert.deepEqual(result, { restart: false });
  assert.deepEqual(ctx.calls.map((c) => c.role), ['reviewer', 'reviewer']);
  assert.equal(ctx.getMergedPr(), null);
  assert.equal(ctx.state.lanes[0].fixRound, 0);
  assert.deepEqual(ctx.addedLabels, ['ss:blocked']);
  assert.deepEqual(ctx.removedLabels, ['ss:wip', 'ss:go', 'rt:wip', 'rt:go']);
  assert.equal(ctx.comments.length, 1);
  assert.match(ctx.comments[0], /self-review collision/i);
  assert.match(ctx.state.lanes[0].lastLog, /self-review collision/i);

  const outcomesPath = join(projectDir(ctx.home, ctx.slug), 'state', 'outcomes.jsonl');
  if (existsSync(outcomesPath)) {
    const { events } = readOutcomesJsonl(readFileSync(outcomesPath, 'utf8'));
    assert.equal(events.filter((e) => e.kind === 'rework').length, 0);
  }
});
