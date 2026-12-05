// Decision trace (#557): six-column TSV rows, append-only; rt-delegate writes one row per dispatch by default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COLUMNS, DECISION_TRACE_PATH, appendDecision } from '../scripts/decision-trace.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const skill = new URL('../.agents/skills/roundtable-work/templates/', import.meta.url);
const ROW = { phase: 'build', decision: 'run developer executor', why: 'ticket card dispatched', evidence: 'logs/delegate/wd-developer.log', result: 'exit=0' };
const FAKE_PI = `#!/usr/bin/env bash\nprintf 'Verdict: pass\\nok\\n'\n`;
const SKIP = new Set(['releases', 'test', 'deploy', 'config.env', 'state', 'logs', 'locks', 'status.tsv']);

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const readRows = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'));

// host/ copied as <base>/host (RT_HOME) with runtime/ and the trace helper beside it, as in the repo; fake pi on PATH.
function sandbox(t) {
  const base = tmp(t);
  const root = join(base, 'host');
  mkdirSync(root);
  for (const name of readdirSync(join(repo, 'host'))) {
    if (!SKIP.has(name)) cpSync(join(repo, 'host', name), join(root, name), { recursive: true });
  }
  cpSync(join(repo, 'runtime'), join(base, 'runtime'), { recursive: true });
  mkdirSync(join(base, 'scripts'));
  cpSync(join(repo, 'scripts', 'decision-trace.mjs'), join(base, 'scripts', 'decision-trace.mjs'));
  writeFileSync(join(root, 'config.env'), 'RT_HARNESS=pi\nRT_MODEL=main-model\nRT_DECIDER_MODEL=verify-model\nRT_XCHECK_MODEL=xcheck-model\n');
  const fakebin = join(base, 'fakebin');
  mkdirSync(fakebin);
  writeFileSync(join(fakebin, 'pi'), FAKE_PI, { mode: 0o755 });
  writeFileSync(join(fakebin, 'timeout'), '#!/bin/sh\nwhile case "$1" in -*) true;; *) false;; esac; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${fakebin}:${process.env.PATH}`, RT_HOME: root, RT_AGENT_SANDBOX: '0' };
  const wd = join(base, 'wd');
  mkdirSync(wd);
  const card = join(base, 'card.md');
  writeFileSync(card, 'assignment\n');
  return { wd, card, run: (cmd, args) => spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', timeout: 30_000 }) };
}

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

test('rt-delegate writes a decision row by default and points the delivery record at the trace', (t) => {
  const { wd, card, run } = sandbox(t);
  const r = run('bin/rt-delegate', ['developer', card, wd]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\[rt-delegate\] decision-trace: \.roundtable\/state\/decision-trace\.tsv$/m);
  const rows = readRows(join(wd, DECISION_TRACE_PATH));
  assert.deepEqual(rows[0], COLUMNS);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].slice(1, 4), ['build', 'run developer executor', 'ticket card dispatched']);
  assert.match(rows[1][4], /^logs\/delegate\/.+\.log$/);
  assert.equal(rows[1][5], 'exit=0');
});

test('assignment and delivery templates point at the decision trace', () => {
  for (const name of ['assignment.md', 'delivery.md']) {
    assert.match(readFileSync(new URL(name, skill), 'utf8'), /\.roundtable\/state\/decision-trace\.tsv/);
  }
});
