import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTriageGate, parseTriageRows, loadTriageRows, persistTriageRows } from '../../runtime/lib/triage-rows.mjs';

const now = () => '2026-01-01T00:00:00.000Z';
const fence = rows => `Review notes.\n\n\`\`\`rt-triage\n${JSON.stringify(rows)}\n\`\`\`\n`;
const row = (finding_id, disposition = 'non-blocking', extra = {}) => ({
  finding_id, disposition, reason: `reason ${finding_id}`, evidence: '', ...extra,
});

test('parses rt-triage rows and stamps verifiedAt from the injected clock', () => {
  const rows = parseTriageRows(fence([
    row('F1', 'blocking', { evidence: 'a.mjs:3 node --test a.test.mjs fails' }),
    row('F2', 'out-of-scope'),
  ]), { now });
  assert.deepEqual(rows, [
    { finding_id: 'F1', disposition: 'blocking', reason: 'reason F1', evidence: 'a.mjs:3 node --test a.test.mjs fails', verifiedAt: now() },
    { finding_id: 'F2', disposition: 'out-of-scope', reason: 'reason F2', evidence: '', verifiedAt: now() },
  ]);
});

test('fails closed on unparseable reviewer output', () => {
  const bad = [
    'no block here',
    `\`\`\`rt-triage\n[]\n\`\`\`\n${fence([])}`,
    '```rt-triage\n{"finding_id":"F1"}\n```',
    fence([{ finding_id: 'F1', disposition: 'maybe', reason: 'r', evidence: '' }]),
    fence([{ finding_id: 'F1', disposition: 'non-blocking', reason: 'r' }]),
    fence([row('F1', 'non-blocking', { extra: 1 })]),
    fence([row('F1', 'non-blocking', { reason: 3 })]),
    fence([row('', 'non-blocking')]),
    fence([row('F1', 'non-blocking', { reason: '' })]),
    fence([row('F1'), row('F1')]),
    fence([row('F1', 'blocking')]),
    fence([row('F1', 'in-scope-miss', { evidence: '' })]),
  ];
  for (const text of bad) assert.throws(() => parseTriageRows(text, { now }), TypeError, text);
  assert.throws(() => parseTriageRows('```rt-triage\n{"finding_id":"F1"\n```', { now }), SyntaxError);
});

test('persists rows per issue and keeps earlier rows across two rounds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'triage-'));
  try {
    const file = join(dir, 'issue-792.json');
    assert.deepEqual(await loadTriageRows(file), []);

    const round1 = parseTriageRows(fence([row('F1', 'blocking', { evidence: 'x:1 test t1 fails' }), row('F2')]), { now });
    await persistTriageRows({ file, issue: 792, rows: round1 });

    const round2 = parseTriageRows(fence([row('F1', 'non-blocking', { reason: 'fixed' }), row('F3', 'out-of-scope')]), { now: () => '2026-01-02T00:00:00.000Z' });
    const stored = await persistTriageRows({ file, issue: 792, rows: round2 });

    assert.deepEqual(stored.map(r => r.finding_id), ['F2', 'F1', 'F3']);
    assert.equal(stored.find(r => r.finding_id === 'F1').disposition, 'non-blocking');
    assert.deepEqual(await loadTriageRows(file), stored);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).issue, 792);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a malformed stored file throws instead of resetting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'triage-'));
  try {
    const file = join(dir, 'bad.json');
    await writeFile(file, '{"version":2}');
    await assert.rejects(loadTriageRows(file), TypeError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createTriageGate hands a later round the rows an earlier triage persisted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'triage-'));
  try {
    const file = join(dir, 'issue-793.json');
    const empty = await createTriageGate({ file, issue: '793' });
    assert.deepEqual(empty.previous, []);

    await empty.triage({ rationale: fence([row('F1', 'blocking', { evidence: 'x:1 test t1 fails' })]) });
    const later = await createTriageGate({ file, issue: '793' });
    assert.deepEqual(later.previous.map(r => [r.finding_id, r.disposition]), [['F1', 'blocking']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
