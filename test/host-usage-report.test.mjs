// rt-metrics-report --usage: rollups by harness, model, role and top issues over a fixture ledger (#718).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT = join(repo, 'host', 'bin', 'rt-metrics-report');

// Hand-computed expectations; columns: calls | input | output | cache read | cache write | cost.
const LEDGER = [
  { issue: 718, role: 'developer', harness: 'pi', mode: 'dispatch', model: 'm-a', inputTokens: 10, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 5, wallMs: 0, cost: 0.5, at: 1 },
  { issue: 718, role: 'reviewer', harness: 'pi', mode: 'dispatch', model: 'm-b', inputTokens: 20, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 0, cost: 0.25, at: 2 },
  { issue: 719, role: 'developer', harness: 'codex', mode: 'dispatch', model: 'm-a', inputTokens: 30, outputTokens: 4, cacheReadTokens: 50, cacheWriteTokens: 1, wallMs: 0, cost: 0.125, at: 3 },
  // legacy row without harness/mode/cache fields
  { issue: 700, role: 'fixer', model: 'm-b', inputTokens: 5, outputTokens: 1, wallMs: 0, cost: 0, at: 4 },
];

function report(args) {
  const home = mkdtempSync(join(tmpdir(), 'rt-usage-report-'));
  try {
    mkdirSync(join(home, 'state'));
    mkdirSync(join(home, 'state', 'metrics'), { recursive: true });
    writeFileSync(join(home, 'state', 'metrics', 'daily.jsonl'), JSON.stringify({ date: '2026-11-21', phase: 'fixture' }) + '\n');
    writeFileSync(join(home, 'state', 'usage-ledger.jsonl'), LEDGER.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const r = spawnSync('python3', [REPORT, ...args], { env: { PATH: process.env.PATH, RT_HOME: home, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('--usage groups totals by harness, model and role, and lists top issues', () => {
  const out = report(['--usage']);
  assert.match(out, /^\| pi \| 2 \| 30 \| 5 \| 100 \| 5 \| 0\.7500 \|$/m, 'harness pi');
  assert.match(out, /^\| codex \| 1 \| 30 \| 4 \| 50 \| 1 \| 0\.1250 \|$/m, 'harness codex');
  assert.match(out, /^\| unknown \| 1 \| 5 \| 1 \| 0 \| 0 \| 0\.0000 \|$/m, 'legacy row defaults to unknown');
  assert.match(out, /^\| m-a \| 2 \| 40 \| 6 \| 150 \| 6 \| 0\.6250 \|$/m, 'model m-a');
  assert.match(out, /^\| m-b \| 2 \| 25 \| 4 \| 0 \| 0 \| 0\.2500 \|$/m, 'model m-b');
  assert.match(out, /^\| developer \| 2 \| 40 \| 6 \| 150 \| 6 \| 0\.6250 \|$/m, 'role developer');
  assert.match(out, /^\| reviewer \| 1 \| 20 \| 3 \| 0 \| 0 \| 0\.2500 \|$/m, 'role reviewer');
  assert.match(out, /^\| fixer \| 1 \| 5 \| 1 \| 0 \| 0 \| 0\.0000 \|$/m, 'role fixer');
  assert.match(out, /^\| 718 \| 2 \| 30 \| 5 \| 100 \| 5 \| 0\.7500 \|$/m, 'issue 718 first (largest total)');
  assert.ok(out.indexOf('| 718 |') < out.indexOf('| 719 |') && out.indexOf('| 719 |') < out.indexOf('| 700 |'), 'top issues sorted by total tokens');
});

test('the default summary includes the usage breakdown', () => {
  assert.match(report([]), /^\| m-a \| 2 \| 40 /m);
});
