import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { runQueue } from './observation-fixture.mjs';
import { buildPrRecord, upsertPrRecord } from '../../runtime/lib/pr-record.mjs';

const fixedCommit = async () => '2026-01-01T00:00:00Z';

async function runCase(failure, { entry = '53', prBody = 'Closes #53' } = {}) {
  const root = await mkdtemp(join(process.cwd(), 'rt53-test-'));
  const calls = [];
  let ciCalls = 0;
  const github = {
    async addLabel(_pr, label) { calls.push(label); },
    async recordedEscalationApproval() { return null; },
    async getPullRequest() { calls.push('pr'); return { state: 'open', draft: false, mergeable: true, head: 'a'.repeat(40), body: `${prBody}
${upsertPrRecord('', buildPrRecord({ issue: '53', head: 'a'.repeat(40), tree: 'tree', passed: ['gate0', 'gate1', 'gate2', 'ci'] }))}`, files: [failure === 'safety' ? '.github/workflows/check.yml' : 'runtime/rtd.mjs'] }; },
    async requiredGreen() { calls.push('ci'); ciCalls++; if (failure === 'ci-error') throw new Error('offline'); if (failure === 'pending') return { green: false, status: 'pending' }; return !(failure === 'ci' || (failure === 'recheck' && ciCalls === 2)); },
    async squashMerge(_pr, options) { calls.push(['squash', options]); },
  };
  const autoMerge = {
    async context() { return { head: 'a'.repeat(40), tree: 'tree', pr: 90, highRisk: true, changedFiles: [failure === 'safety' ? '.github/workflows/check.yml' : 'runtime/rtd.mjs'] }; },
    gates: {
      async gate0() { calls.push('gate0'); return failure !== 'gate0'; },
      async reviewer() { calls.push('gate1'); if (failure === 'unavailable') throw Object.assign(new Error('offline'), { code: 'REVIEWER_UNAVAILABLE' }); return { passed: failure !== 'gate1', head: 'a'.repeat(40), rationale: '```rt-triage\n[]\n```' }; },
      async crossCheck() { calls.push('gate2'); return failure !== 'gate2'; },
    }, github,
  };
  try {
    const result = await runQueue({ commitTime: fixedCommit, workRoot: root, queue: [entry], autoMerge, models: { reviewer: 'model-review-strong', crossCheck: 'model-crosscheck' }, handler: async ({ phase }) => ({ exitCode: 0, output: phase === 'reviewing' ? '审查结论：通过' : 'ok' }) });
    return { result, calls };
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('worker completion runs ordered gates and rechecked CI through one squash entry point', async () => {
  const { result, calls } = await runCase();
  assert.equal(result.outcomes[0].status, 'done');
  assert.deepEqual(calls, ['pr', 'pr', 'gate0', 'pr', 'gate1', 'gate2', 'ci', 'pr', 'ci', ['squash', { method: 'squash', sha: 'a'.repeat(40) }]]);
});

test('owner-run issues: a Part of PR passes pr-link through finalize; a plain issue with Part of still needs Closes', async () => {
  const owner = await runCase(undefined, { entry: { id: '53', labels: ['rt:owner'] }, prBody: 'Part of #53' });
  assert.equal(owner.result.outcomes[0].status, 'done');
  assert.equal(owner.calls.at(-1)[0], 'squash');
  const plain = await runCase(undefined, { entry: { id: '53', labels: ['type:feature'] }, prBody: 'Part of #53' });
  assert.notEqual(plain.result.outcomes[0].status, 'done');
  assert.equal(plain.calls.includes('gate0'), false);
});

test('worker completion fails closed on gate failures, unavailable reviewer and CI failures', async () => {
  for (const failure of ['gate0', 'gate1', 'gate2', 'unavailable', 'safety', 'ci', 'pending', 'ci-error', 'recheck']) {
    const { result, calls } = await runCase(failure);
    assert.notEqual(result.outcomes[0].status, 'done', failure);
    assert.equal(calls.some(Array.isArray), false, failure);
    if (failure === 'unavailable') assert.equal(calls.filter(x => x === 'gate1').length, 2);
  }
});

test('finalizing decisions are applied before any auto-merge work', async () => {
  for (const decision of [{ decision: { decision: 'do', reason: 'continue' } }, { decisionFile: 'DECISION=continue\nContinue work' }]) {
    const root = await mkdtemp(join(process.cwd(), 'rt53-test-'));
    let contextCalls = 0;
    try {
      const result = await runQueue({ commitTime: fixedCommit, workRoot: root, queue: ['53'], autoMerge: { async context() { contextCalls++; throw new Error('unexpected merge'); } }, handler: async ({ phase }) => ({ exitCode: 0, output: phase === 'reviewing' ? '审查结论：通过' : 'ok', ...(phase === 'finalizing' ? decision : {}) }) });
      assert.equal(result.outcomes[0].status, 'queued');
      assert.equal(contextCalls, 0);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});
