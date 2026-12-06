import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTriageGate, loadTriageRows } from '../../runtime/lib/triage-rows.mjs';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const fence = rows => `Review.\n\n\`\`\`rt-triage\n${JSON.stringify(rows)}\n\`\`\`\n`;
const blocking = evidence => fence([{ finding_id: 'F1', disposition: 'blocking', reason: 'r', evidence }]);

async function withGate(options, body) {
  const dir = await mkdtemp(join(tmpdir(), 'triage-checks-'));
  try {
    const file = join(dir, '755.json');
    await body(await createTriageGate({ file, issue: '755', ...options }), file);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('pass: SHA evidence equal to the reviewed head, and path:line evidence', () => withGate({}, async (gate) => {
  const rows = await gate.triage({ head: HEAD, rationale: blocking(`${HEAD} fixed`) });
  assert.deepEqual(rows.map(r => r.finding_id), ['F1']);
  await gate.triage({ head: HEAD, rationale: blocking('a.mjs:3 guard present') });
}));

test('pass: a fresh verifiedAt is not older than the latest commit', () => withGate({ latestCommitAt: '2025-12-31T00:00:00.000Z' }, async (gate) => {
  await gate.triage({ head: HEAD, rationale: blocking('a.mjs:3 guard present') });
}));

test('missing-evidence: free text on a blocking row fails and persists nothing', () => withGate({}, async (gate, file) => {
  await assert.rejects(gate.triage({ head: HEAD, rationale: blocking('looks wrong to me') }), { message: 'missing-evidence:F1' });
  await assert.rejects(gate.triage({ head: HEAD, rationale: blocking('node') }), { message: 'missing-evidence:F1' });
  assert.deepEqual(await loadTriageRows(file), []);
}));

test('stale-sha: SHA evidence that is not the reviewed head fails', () => withGate({}, async (gate) => {
  const old = 'fedcba9876543210fedcba9876543210fedcba98';
  await assert.rejects(gate.triage({ head: HEAD, rationale: blocking(old) }), { message: 'stale-sha:F1' });
}));

test('stale-timestamp: verifiedAt older than the latest commit fails', () => withGate({ latestCommitAt: '2099-01-01T00:00:00.000Z' }, async (gate) => {
  await assert.rejects(gate.triage({ head: HEAD, rationale: blocking('a.mjs:3 guard present') }), { message: 'stale-timestamp:F1' });
}));

test('stale-timestamp: an unparseable latest commit time fails closed', () => withGate({ latestCommitAt: 'not-a-date' }, async (gate) => {
  await assert.rejects(gate.triage({ head: HEAD, rationale: blocking('a.mjs:3 guard present') }), { message: 'stale-timestamp:F1' });
}));

test('stale-timestamp: a commit newer than the round start fails and persists nothing', () => withGate({ latestCommitAt: '2001-01-01T00:00:00.000Z', reviewStartedAt: '2000-01-01T00:00:00.000Z' }, async (gate, file) => {
  await assert.rejects(gate.triage({ head: HEAD, rationale: blocking('a.mjs:3 guard present') }), { message: 'stale-timestamp:F1' });
  assert.deepEqual(await loadTriageRows(file), []);
}));

test('stale-timestamp is skipped when no latest commit time is injected', () => withGate({}, async (gate) => {
  await gate.triage({ head: HEAD, rationale: blocking('a.mjs:3 guard present') });
}));
