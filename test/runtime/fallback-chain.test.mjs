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
