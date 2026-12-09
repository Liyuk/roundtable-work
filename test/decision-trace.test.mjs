// Decision trace (#557): six-column TSV rows, append-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COLUMNS, DECISION_TRACE_PATH, appendDecision } from '../scripts/decision-trace.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const skill = new URL('../.agents/skills/roundtable-work/templates/', import.meta.url);
const ROW = { phase: 'build', decision: 'run developer executor', why: 'ticket card dispatched', evidence: 'logs/delegate/wd-developer.log', result: 'exit=0' };

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const readRows = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'));

test('the trace header is the six show-me-your-work columns in order, tab-separated', (t) => {
  const file = appendDecision(ROW, tmp(t));
  assert.equal(readFileSync(file, 'utf8').split('\n')[0], 'ts\tphase\tdecision\twhy\tevidence\tresult');
  assert.deepEqual(COLUMNS, ['ts', 'phase', 'decision', 'why', 'evidence', 'result']);
});

test('each decision is one six-cell row after the header', (t) => {
  const root = tmp(t);
  appendDecision(ROW, root);
  const file = appendDecision({ ...ROW, decision: 'run fixer executor' }, root);
  const rows = readRows(file);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.length), [6, 6, 6]);
  assert.equal(rows[2][2], 'run fixer executor');
});

test('ts is UTC ISO 8601 ending in Z', (t) => {
  const file = appendDecision(ROW, tmp(t));
  assert.match(readRows(file)[1][0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

test('an empty evidence cell becomes evidence: none, and tabs or newlines in a cell cannot split a row', (t) => {
  const root = tmp(t);
  appendDecision({ ...ROW, evidence: '' }, root);
  const file = appendDecision({ ...ROW, why: 'a\tb\nc' }, root);
  const rows = readRows(file);
  assert.equal(rows[1][4], 'evidence: none');
  assert.equal(rows[2][3], 'a b c');
  assert.deepEqual(rows.map((row) => row.length), [6, 6, 6]);
});

test('a superseding decision is a new row and leaves earlier row bytes unchanged', (t) => {
  const root = tmp(t);
  const file = appendDecision(ROW, root);
  const before = readFileSync(file, 'utf8');
  appendDecision({ ...ROW, decision: 'run fixer instead', why: 'reviewer rejected', result: 'pending' }, root);
  const after = readFileSync(file, 'utf8');
  assert.equal(after.slice(0, before.length), before);
  assert.equal(readRows(file).length, 3);
});

test('a call without a root writes the row to the working directory by default', (t) => {
  const root = tmp(t);
  const helper = pathToFileURL(join(repo, 'scripts', 'decision-trace.mjs')).href;
  const script = `import(${JSON.stringify(helper)}).then((m) => m.appendDecision(${JSON.stringify(ROW)}))`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readRows(join(root, DECISION_TRACE_PATH)).length, 2);
});

test('assignment and delivery templates point at the decision trace', () => {
  for (const name of ['assignment.md', 'delivery.md']) {
    assert.match(readFileSync(new URL(name, skill), 'utf8'), /\.roundtable\/state\/decision-trace\.tsv/);
  }
});
