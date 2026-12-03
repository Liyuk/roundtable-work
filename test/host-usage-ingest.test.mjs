// rt-usage-ingest persists session JSONL usage idempotently; rt-metrics reads the ledger into daily rows (#718).
// Fixture sessions and a fake gh only; no network, no host paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const INGEST = join(repo, 'host', 'bin', 'rt-usage-ingest');
const METRICS = join(repo, 'host', 'bin', 'rt-metrics');
const REPORT = join(repo, 'host', 'bin', 'rt-metrics-report');

const line = (o) => JSON.stringify(o);
const assistant = (id, ts, usage) => line({ type: 'message', id, parentId: null, timestamp: ts,
  message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], model: 'claude-x', usage, timestamp: 1 } });
const SESSION = [
  line({ type: 'session', version: 3, id: 'sess-718', timestamp: '2026-11-21T18:00:00.000Z', cwd: '/work' }),
  line({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-11-21T18:00:01.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } }),
  assistant('a1', '2026-11-21T18:00:02.000Z', { input: 100, output: 10, cacheRead: 1000, cacheWrite: 50, totalTokens: 1160, cost: { total: 0.02 } }),
  assistant('a2', '2026-11-21T18:01:00.000Z', { input: 200, output: 20, cacheRead: 2000, cacheWrite: 0, totalTokens: 2220, cost: { total: 0.04 } }),
  line({ type: 'usage', id: 'w1', parentId: 'a2', timestamp: '2026-11-21T18:05:00.000Z', kind: 'cache_warm', provider: 'anthropic', model: 'claude-y',
    usage: { input: 0, output: 0, cacheRead: 500, cacheWrite: 0, totalTokens: 500, cost: { total: 0.001 } } }),
  '{"type":"message","id":"a3"', // a session still being written ends in a partial line
].join('\n') + '\n';

// Fake gh for rt-metrics: serves gh.json for `gh api --paginate repos/...`; graphql returns {}.
const FAKE_GH = `#!/usr/bin/env python3
import json, sys
from pathlib import Path
args = sys.argv[1:]
if "graphql" in args:
    print("{}")
    sys.exit(0)
path = next(a for a in args if a.startswith("repos/")).split("?")[0]
key = next(k for k in ("issues", "pulls", "comments", "events") if path.endswith("/" + k))
print(json.dumps(json.loads(Path(__file__).with_name("gh.json").read_text())[key]))
`;
const GH = {
  issues: [{ number: 718, title: 'fixture usage issue', created_at: '2026-11-20T00:00:00Z', state: 'open', labels: [], body: '', html_url: 'https://example.invalid/issues/718' }],
  pulls: [], comments: [], events: [],
};

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'rt-usage-ingest-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'sessions', '718'), { recursive: true });
  mkdirSync(join(home, 'state', 'issues'), { recursive: true });
  writeFileSync(join(home, 'sessions', '718', 'chief.jsonl'), SESSION);
  writeFileSync(join(home, 'state', 'issues', '718.json'), JSON.stringify({ pr: 720, commitSha: 'abc1234' }));
  return home;
}

const run = (cmd, args, env) => spawnSync(cmd, args, { env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', ...env }, encoding: 'utf8' });
const ingest = (home) => run('python3', [INGEST], { RT_HOME: home });
const ledger = (home) => readFileSync(join(home, 'state', 'usage-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const sum = (rows, k) => rows.reduce((s, r) => s + r[k], 0);

test('ingest appends one normalized row per usage entry, skipping a partial line', (t) => {
  const home = fixture(t);
  const r = ingest(home);
  assert.equal(r.status, 0, r.stderr);
  const rows = ledger(home);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    issue: 718, role: 'chief', harness: 'pi', mode: 'dispatch', model: 'claude-x',
    inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 50, wallMs: 0, cost: 0.02,
    at: Date.parse('2026-11-21T18:00:02.000Z'), sessionId: 'sess-718', entryId: 'a1', pr: 720, commitSha: 'abc1234',
  });
  assert.equal(rows[2].model, 'claude-y', 'usage entries carry their own model');
  assert.equal(sum(rows, 'cacheReadTokens'), 3500);
  assert.equal(sum(rows, 'cacheWriteTokens'), 50);
});

test('re-running ingestion does not change totals; only new entries are appended', (t) => {
  const home = fixture(t);
  ingest(home);
  const first = ledger(home);
  assert.equal(ingest(home).status, 0);
  assert.deepEqual(ledger(home), first, 'second run appends nothing');

  appendFileSync(join(home, 'sessions', '718', 'chief.jsonl'), assistant('a3', '2026-11-21T18:10:00.000Z', { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }) + '\n');
  ingest(home);
  const after = ledger(home);
  assert.equal(after.length, 4);
  assert.equal(sum(after, 'inputTokens'), 307);
});

test('rt-metrics ingests the ledger so daily rows carry usage and cache totals', (t) => {
  const home = fixture(t);
  const fake = join(home, 'gh');
  writeFileSync(fake, FAKE_GH);
  chmodSync(fake, 0o755);
  writeFileSync(join(home, 'gh.json'), JSON.stringify(GH));
  mkdirSync(join(home, 'logs'));
  const r = run('python3', [METRICS], { HOME: home, RT_HOME: home, RT_GH_REAL: fake, RT_REPO: 'example/fixture' });
  assert.equal(r.status, 0, r.stderr);
  const rows = readFileSync(join(home, 'state', 'metrics', 'daily.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const day = rows.find((row) => row.date === '2026-11-21');
  assert.equal(day.usage_calls, 3);
  assert.equal(day.usage_input_tokens, 300);
  assert.equal(day.usage_output_tokens, 30);
  assert.equal(day.usage_cache_read_tokens, 3500);
  assert.equal(day.usage_cache_write_tokens, 50);
  assert.equal(rows.find((row) => row.date === '2026-11-20').usage_calls, 0, 'days without usage are zero, not null');
});

test('the usage report shows ingested session usage by harness, model, role and issue', (t) => {
  const home = fixture(t);
  ingest(home);
  const r = run('python3', [REPORT, '--usage'], { RT_HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\| pi \| 3 \| 300 \| 30 \| 3500 \| 50 \| 0\.0610 \|$/m);
  assert.match(r.stdout, /^\| claude-x \| 2 \| 300 \| 30 \| 3000 \| 50 \| 0\.0600 \|$/m);
  assert.match(r.stdout, /^\| chief \| 3 \| 300 \| 30 \| 3500 \| 50 \| 0\.0610 \|$/m);
  assert.match(r.stdout, /^\| 718 \| 3 \| 300 \| 30 \| 3500 \| 50 \| 0\.0610 \|$/m);
});
