import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextChainIndex } from '../../runtime/lib/fallback.mjs';
import { createStateStore } from '../../runtime/lib/state.mjs';
import { validateCandidates } from '../../runtime/lib/harness.mjs';
import { issueTotals, loadUsageLedger, recordUsageRow, rollup, createLedger, recordUsage } from '../../runtime/lib/usage-ledger.mjs';
import { ROLES, validateRouting } from '../../runtime/lib/routing.mjs';
import { runQueue } from './observation-fixture.mjs';

const A = { harness: 'pi', model: 'example/model-a' };
const B = { harness: 'pi', model: 'example/model-b' };
const chain = [A, B];

test('nextChainIndex keeps the entry below the threshold and advances on the second failure', () => {
  assert.deepEqual(nextChainIndex({ chain, index: 0, failures: 1 }), { index: 0, failures: 1 });
  assert.deepEqual(nextChainIndex({ chain, index: 0, failures: 2 }), { index: 1, failures: 0 });
  assert.deepEqual(nextChainIndex({ chain, index: 1, failures: 1 }), { index: 1, failures: 1 });
});

test('nextChainIndex is exhausted when the last entry reaches the threshold', () => {
  assert.deepEqual(nextChainIndex({ chain, index: 1, failures: 2 }), { exhausted: true });
  assert.deepEqual(nextChainIndex({ chain: [A], index: 0, failures: 2 }), { exhausted: true });
});

const routing = validateRouting({
  version: 1,
  windows: [{
    id: 'fixture',
    from: '2020-01-01T00:00:00Z',
    to: '2100-01-01T00:00:00Z',
    roles: { ...Object.fromEntries(ROLES.map((role) => [role, { harness: 'pi', model: A.model, tier: 'strong' }])), fixer: { harness: 'pi', model: B.model, tier: 'strong' } },
  }],
});
const table = () => ({ version: 1, roles: Object.fromEntries(ROLES.map((role) => [role, [A]])) });

test('a valid fallback chain passes the candidate validation, and an omitted chain is unchanged', () => {
  assert.doesNotThrow(() => validateCandidates({ ...table(), fallbackChain: { developer: [A, B] } }, { routing }));
  assert.doesNotThrow(() => validateCandidates(table(), { routing }));
});

test('an invalid fallback chain is rejected at load time with a named reason', () => {
  const bad = (fallbackChain, deny = []) => () => validateCandidates({ ...table(), fallbackChain }, { routing, deny });
  assert.throws(bad({ developer: [{ harness: 'ghost', model: 'example/model-a' }] }), /fallback chain entries for role "developer" have unknown harness "ghost"/);
  assert.throws(bad({ developer: [{ harness: 'pi', model: 'example/rogue' }] }), /fallback chain entries for role "developer" use model "example\/rogue" which is not authorized/);
  assert.throws(bad({ developer: [B] }, [B.model]), /fallback chain entries for role "developer" use model "example\/model-b" which is on the deny list/);
  assert.throws(bad({ developer: [] }), /fallback chain for role "developer" is empty/);
  assert.throws(bad({ unknown: [A] }), /fallback chain names unknown role "unknown"/);
});

test('ledger switch rows are kept but excluded from every call total', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-chain-ledger-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const call = { issue: '5', role: 'developer', harness: 'pi', model: 'example/model-a', inputTokens: 10, outputTokens: 2, wallMs: 5, cost: 0.5, at: 1 };
  const ledger = createLedger();
  recordUsage(ledger, call);
  const before = { issue: issueTotals(ledger, '5'), rollup: rollup(ledger, 'model') };
  recordUsage(ledger, { issue: '5', role: 'developer', event: 'fallback_switch', from: A, to: B, at: 2, inputTokens: 0, outputTokens: 0, wallMs: 0, cost: 0 });
  assert.deepEqual(issueTotals(ledger, '5'), before.issue);
  assert.deepEqual(rollup(ledger, 'model'), before.rollup);

  await recordUsageRow(workRoot, call);
  await recordUsageRow(workRoot, { issue: '5', role: 'developer', event: 'fallback_switch', from: A, to: B, at: 2, inputTokens: 0, outputTokens: 0, wallMs: 0, cost: 0 });
  const persisted = await loadUsageLedger(workRoot, '5');
  assert.equal(persisted.rows.length, 2);
  assert.deepEqual(issueTotals(persisted, '5'), before.issue);
  assert.equal(JSON.parse(await readFile(join(workRoot, 'state', 'usage', '5.json'), 'utf8')).at(-1).event, 'fallback_switch');
});

test('a developer whose chain entries all fail advances once and then stops with fallback_chain_exhausted', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-chain-run-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const seen = [];
  const handler = async ({ phase, candidate }) => {
    if (phase === 'developing') { seen.push(candidate.model); return { exitCode: 1 }; }
    return { exitCode: 0 };
  };
  const r = await runQueue({ workRoot, queue: ['7'], handler, maxDeveloperAttempts: 10, fallbackChain: chain });
  assert.deepEqual(seen, [A.model, A.model, B.model, B.model]);
  assert.deepEqual([r.outcomes[0].status, r.outcomes[0].reason], ['stop', 'fallback_chain_exhausted']);
  const ledger = await loadUsageLedger(workRoot, '7');
  assert.deepEqual(ledger.rows.map((row) => [row.event, row.from, row.to]), [['fallback_switch', A, B]]);
});

test('without a fallback chain the developer runs as before and no switch is recorded', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-chain-off-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const seen = [];
  const handler = async ({ phase, candidate }) => {
    if (phase === 'developing') { seen.push(candidate); return { exitCode: 1 }; }
    return { exitCode: 0 };
  };
  const r = await runQueue({ workRoot, queue: ['8'], handler, maxDeveloperAttempts: 2 });
  assert.deepEqual(seen, [undefined, undefined]);
  assert.equal(r.outcomes[0].reason, 'developer_budget_exhausted');
  assert.deepEqual((await loadUsageLedger(workRoot, '8')).rows, []);
});

test('a successful developer round between two failures resets the count and does not switch the chain', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-chain-reset-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const seen = [];
  const developing = [1, 0, 1, 0];
  let decide = true;
  const handler = async ({ phase, candidate }) => {
    if (phase === 'developing') { seen.push(candidate.model); return { exitCode: developing.shift(), output: 'ok' }; }
    if (phase === 'finalizing' && decide) return { exitCode: 0, decision: { decision: 'ask', category: 'scope', question: 'Continue?' } };
    return { exitCode: 0, output: phase === 'reviewing' ? 'Verdict: pass' : 'ok' };
  };
  const modelRouter = () => 'configured-escalation-model';
  const first = await runQueue({ workRoot, queue: ['9'], handler, modelRouter, maxDeveloperAttempts: 10, fallbackChain: chain });
  assert.equal(first.outcomes[0].status, 'waiting_external');
  decide = false;
  await runQueue({ workRoot, queue: ['9'], handler, modelRouter, escalationAdapter: async () => ({ decision: 'do', reason: 'Resolved.' }), maxDeveloperAttempts: 10, fallbackChain: chain });
  await runQueue({ workRoot, queue: ['9'], handler, modelRouter, maxDeveloperAttempts: 10, fallbackChain: chain });
  assert.deepEqual(seen, [A.model, A.model, A.model, A.model]);
  assert.deepEqual((await loadUsageLedger(workRoot, '9')).rows, []);
});

test('e2e-failure retries count toward the chain: two consecutive e2e failures switch to the next entry', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-chain-e2e-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const seen = [];
  const handler = async ({ phase, candidate }) => {
    if (phase === 'developing') { seen.push(candidate.model); return { exitCode: 0, output: 'ok' }; }
    return { exitCode: 0, output: phase === 'reviewing' ? 'Verdict: pass' : 'ok' };
  };
  const e2eExec = async () => ({ code: 1, timedOut: false });
  const r = await runQueue({ workRoot, queue: ['10'], handler, e2eExec, e2eConfig: { e2e: { command: 'npm run e2e', timeoutMs: 1000 } }, maxDeveloperAttempts: 10, fallbackChain: chain });
  assert.deepEqual(seen, [A.model, A.model, B.model, B.model]);
  assert.deepEqual([r.outcomes[0].status, r.outcomes[0].reason], ['stop', 'fallback_chain_exhausted']);
  assert.deepEqual((await loadUsageLedger(workRoot, '10')).rows.map((row) => [row.event, row.from, row.to]), [['fallback_switch', A, B]]);
});

test('a persisted fallback index past the end of a shortened chain runs the last entry', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-chain-clamp-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const store = await createStateStore({ workRoot });
  await store.update('11', (s) => { s.fallback = { index: 5, failures: 0 }; });
  const seen = [];
  const handler = async ({ phase, candidate }) => {
    if (phase === 'developing') { seen.push(candidate?.model); return { exitCode: 0, output: 'ok' }; }
    return { exitCode: 0, output: phase === 'reviewing' ? 'Verdict: pass' : 'ok' };
  };
  await runQueue({ workRoot, queue: ['11'], handler, maxDeveloperAttempts: 2, fallbackChain: chain });
  assert.deepEqual(seen, [B.model]);
});
