// rt-kpi (#723): fixtures are synthetic; expected values are worked by hand from the spec formulas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const KPI = join(bin, 'rt-kpi');
const REPORT = join(bin, 'rt-metrics-report');
// Loads rt-kpi as a module and maps the per-PR adapter keys to their spec names, so PR-level fixtures can be fed in.
// rt-metrics writes no per-PR list today (see FIELD_MAP), so the real mapping yields no PR rows.
const SHIM = `import importlib.machinery as m, importlib.util as u, sys
ld = m.SourceFileLoader("rt_kpi", sys.argv[1]); sp = u.spec_from_loader("rt_kpi", ld)
mod = u.module_from_spec(sp); ld.exec_module(mod)
mod.FIELD_MAP.update({k: k for k in ("merged_prs", "pr", "issue", "merged_at", "first_pass", "issue_s", "effective_lead_ms", "title", "branch", "blocked_issues", "reverts_pr")})
sys.exit(mod.main(sys.argv[2:]))`;
const WIN = ['--from', '2026-11-12', '--to', '2026-11-12'];
const ms = (iso) => Date.parse(iso);

function fixture(t, { daily = [], usage = [], reverts } = {}) {
  const state = mkdtempSync(join(tmpdir(), 'rt-kpi-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, 'metrics'));
  const jsonl = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join('');
  writeFileSync(join(state, 'metrics', 'daily.jsonl'), jsonl(daily));
  writeFileSync(join(state, 'usage-ledger.jsonl'), jsonl(usage));
  if (reverts) writeFileSync(join(state, 'reverts.jsonl'), jsonl(reverts));
  return state;
}

function kpi(state, args = [], { patch = true } = {}) {
  const rv = join(state, 'reverts.jsonl');
  const argv = ['--state', state, '--format', 'json', '--out', '-', ...WIN, ...(existsSync(rv) ? ['--reverts', rv] : []), ...args];
  const r = spawnSync('python3', patch ? ['-c', SHIM, KPI, ...argv] : [KPI, ...argv], { encoding: 'utf8' });
  return { code: r.status, err: r.stderr, json: r.status === 0 ? JSON.parse(r.stdout) : null };
}

// Per-PR record in the adapter shape. fp = first_pass, lead = effective_lead_ms.
const pr = (n, o = {}) => ({
  pr: n,
  issue: 'issue' in o ? o.issue : String(n),
  merged_at: o.at ?? '2026-11-12T10:00:00-08:00',
  first_pass: o.fp ?? null,
  effective_lead_ms: o.lead ?? null,
  title: o.title ?? `pr ${n}`,
});
const day = (merged_prs, extra = {}) => ({ date: '2026-11-12', merged_prs, ...extra });
const use = (o) => ({
  role: 'chief', harness: 'pi', inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, at: ms('2026-11-12T10:00:00-08:00'), ...o,
});

test('1 first_pass: 3 first-pass merges, 1 reverted, 1 not first-pass -> 2/4', (t) => {
  const state = fixture(t, {
    daily: [day([pr(1, { fp: true }), pr(2, { fp: true }), pr(3, { fp: true }), pr(4, { fp: false })])],
    reverts: [{ revert_pr: 9, reverted_pr: 2, merged_at: '2026-11-12T11:00:00-08:00' }],
  });
  const r = kpi(state);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.kpis.first_pass_merge_rate, 0.5);
});

test('2 revert PRs are not work; the reverted PR leaves merged_effective', (t) => {
  const state = fixture(t, {
    daily: [day([pr(10, { issue: '1' }), pr(11, { issue: '2' }), pr(12, { title: 'Revert "pr 11" (#11)' })])],
  });
  const { inputs } = kpi(state).json;
  assert.deepEqual([inputs.merged_raw, inputs.reverted, inputs.merged_effective, inputs.merged_issues], [2, 1, 1, 1]);
});

test('3 a revert merged after as_of is ignored', (t) => {
  const state = fixture(t, {
    daily: [day([pr(5)])],
    reverts: [{ revert_pr: 6, reverted_pr: 5, merged_at: '2026-11-13T01:00:00-08:00' }],
  });
  const { inputs } = kpi(state).json;
  assert.deepEqual([inputs.reverted, inputs.merged_effective], [0, 1]);
});

test('4 effective_throughput = |M| / (EH / 24); null when effective_hours absent', (t) => {
  const on = fixture(t, { daily: [day([pr(1), pr(2)], { effective_hours: 12 })] });
  assert.equal(kpi(on).json.kpis.effective_throughput, 4);
  const off = fixture(t, { daily: [day([pr(1), pr(2)])] });
  assert.equal(kpi(off).json.kpis.effective_throughput, null);
});

test('4b effective_throughput is null when daily rows carry effective_hours but no PR list (merge count unknown)', (t) => {
  const state = fixture(t, { daily: [{ date: '2026-11-12', prs_merged: 5, effective_hours: 10 }] });
  assert.equal(kpi(state, [], { patch: false }).json.kpis.effective_throughput, null);
});

test('4c a PR with reverts_pr N (non-revert title) reverts PR N', (t) => {
  const state = fixture(t, { daily: [day([pr(10), pr(11), { ...pr(12), reverts_pr: 10 }])] });
  const { inputs } = kpi(state).json;
  assert.deepEqual([inputs.merged_raw, inputs.reverted, inputs.merged_effective], [3, 1, 2]);
});

test('5 lead time: median even/odd, p90 nearest-rank, reverted excluded', (t) => {
  const prs = () => Array.from({ length: 10 }, (_, i) => pr(i + 1, { lead: (i + 1) * 1000 }));
  const even = fixture(t, { daily: [day(prs())] });
  assert.deepEqual(kpi(even).json.kpis.effective_lead_time_ms, { median_ms: 5500, p90_ms: 9000, n: 10 });
  const odd = fixture(t, {
    daily: [day(prs())],
    reverts: [{ revert_pr: 12, reverted_pr: 3, merged_at: '2026-11-12T11:00:00-08:00' }],
  });
  assert.deepEqual(kpi(odd).json.kpis.effective_lead_time_ms, { median_ms: 6000, p90_ms: 10000, n: 9 });
});

test('6 cache_hit_rate rate and read_share; pre-#718 rows excluded from C', (t) => {
  const state = fixture(t, {
    usage: [
      use({ issue: 1, inputTokens: 100, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 100 }),
      use({ issue: 2, inputTokens: 50, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 50 }),
      { issue: 3, role: 'chief', inputTokens: 999, outputTokens: 1, at: ms('2026-11-12T10:00:00-08:00') },
    ],
  });
  assert.deepEqual(kpi(state).json.kpis.cache_hit_rate, { rate: 0.5714, read_share: 0.7273, rows_covered: 2, rows_total: 3 });
});

test('7 tokens_per_merged_issue: fully loaded incl. unattributed and revert-helper rows; uncached; cost', (t) => {
  const state = fixture(t, {
    daily: [day([pr(1, { issue: '1' }), pr(2, { issue: '2' })])],
    usage: [
      use({ issue: 1, inputTokens: 100, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 100, cost: 0.5 }),
      use({ issue: null, inputTokens: 40, cost: 0.1 }),
      use({ issue: 'revert', role: 'revert', inputTokens: 20, cost: 0.05 }),
    ],
  });
  assert.deepEqual(kpi(state).json.kpis.tokens_per_merged_issue, { tokens: 285, uncached_tokens: 135, cost: 0.325 });
});

test('8 turns_per_merged_issue with and without a turns field', (t) => {
  const daily = [day([pr(1, { issue: '1' }), pr(2, { issue: '2' })])];
  const plain = fixture(t, { daily, usage: [use({ issue: 1 }), use({ issue: 2 })] });
  assert.equal(kpi(plain).json.kpis.turns_per_merged_issue, 1);
  const turns = fixture(t, { daily, usage: [use({ issue: 1 }), use({ issue: 2 }), use({ issue: 2, turns: 4 })] });
  assert.equal(kpi(turns).json.kpis.turns_per_merged_issue, 3);
});

test('9 waste_rate: reverted-PR, blocked-issue and revert-helper rows; re-landed issue split by PR; partial flag', (t) => {
  const state = fixture(t, {
    daily: [day([
      pr(20, { issue: '5' }), pr(21, { title: 'Revert "x" (#20)' }),
      pr(23, { issue: '8' }), pr(24, { title: 'Revert "y" (#23)' }),
      pr(22, { issue: '6' }), pr(25, { issue: '8' }),
    ], { blocked_issues: ['7'] })],
    usage: [
      use({ pr: 20, issue: '5', inputTokens: 100 }), // reverted PR -> waste
      use({ pr: 23, issue: '8', inputTokens: 50 }), // old PR of the re-landed issue -> waste
      use({ pr: 25, issue: 8, inputTokens: 200 }), // re-land PR -> useful (#718 writes issue as int)
      use({ pr: null, issue: '7', inputTokens: 30 }), // blocked issue, no PR -> waste
      use({ pr: null, issue: 'revert', role: 'revert', inputTokens: 20 }), // revert helper -> waste
      use({ pr: 22, issue: '6', inputTokens: 100 }), // useful
      use({ pr: null, issue: null, inputTokens: 500 }), // unattributed -> excluded
    ],
  });
  assert.deepEqual(kpi(state).json.kpis.waste_rate, { rate: 0.4, partial: false });
  assert.equal(kpi(state, [], { patch: false }).json.kpis.waste_rate.partial, true);
});

test('10 window boundaries in America/Los_Angeles', (t) => {
  const state = fixture(t, {
    daily: [day([
      pr(1, { at: '2026-11-11T23:59:59-08:00' }),
      pr(2, { at: '2026-11-12T00:00:00-08:00' }),
      pr(3, { at: '2026-11-12T23:59:59-08:00' }),
      pr(4, { at: '2026-11-13T00:00:00-08:00' }),
    ])],
    usage: [use({ at: ms('2026-11-12T23:59:00-08:00') }), use({ at: ms('2026-11-13T00:00:00-08:00') })],
  });
  const { inputs } = kpi(state).json;
  assert.deepEqual([inputs.merged_raw, inputs.usage_rows], [2, 1]);
});

test('11 empty inputs: all KPIs null, exit 0; malformed lines counted; from > to exits 2', (t) => {
  const empty = kpi(fixture(t), [], { patch: false });
  assert.equal(empty.code, 0, empty.err);
  assert.deepEqual(empty.json.kpis, {
    first_pass_merge_rate: null,
    effective_throughput: null,
    effective_lead_time_ms: { median_ms: null, p90_ms: null, n: 0 },
    cache_hit_rate: { rate: null, read_share: null, rows_covered: 0, rows_total: 0 },
    tokens_per_merged_issue: { tokens: null, uncached_tokens: null, cost: null },
    turns_per_merged_issue: null,
    waste_rate: { rate: null, partial: true },
  });
  const bad = kpi(fixture(t, { daily: ['not json', day([pr(1)])], usage: ['{"truncated', use({ at: 'garbage' }), use({})] }));
  assert.equal(bad.code, 0, bad.err);
  const { inputs } = bad.json;
  assert.deepEqual([inputs.daily_bad_lines, inputs.usage_bad_lines, inputs.usage_bad_at, inputs.usage_rows], [1, 1, 1, 1]);
  assert.equal(kpi(fixture(t), ['--from', '2026-11-13', '--to', '2026-11-12']).code, 2);
});

test('12 kpi.json is byte-identical across reruns and carries no wall-clock timestamp', (t) => {
  const state = fixture(t, {
    daily: [day([pr(1, { fp: true, lead: 1000 })], { effective_hours: 24 })],
    usage: [use({ issue: 1 })],
  });
  const run = () => {
    const r = spawnSync('python3', ['-c', SHIM, KPI, '--state', state, ...WIN], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(join(state, 'metrics', 'kpi.json'));
  };
  const first = run();
  assert.deepEqual(run(), first);
  assert.equal(existsSync(join(state, 'metrics', 'kpi.json.tmp')), false);
  assert.deepEqual(Object.keys(JSON.parse(first)), ['schema', 'window', 'kpis', 'inputs']);
});

test('13 rt-metrics-report --kpi prints the markdown table with — for nulls; output without the flag unchanged', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-kpi-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'state', 'metrics'), { recursive: true });
  writeFileSync(join(home, 'state', 'metrics', 'daily.jsonl'), JSON.stringify({ date: '2026-11-12', phase: 'x', prs_merged: 0 }) + '\n');
  const env = { ...process.env, RT_HOME: home, RT_METRICS_DAILY: '' };
  const md = spawnSync('python3', [REPORT, '--kpi', ...WIN], { encoding: 'utf8', env });
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /^\| KPI \| Value \| Basis \|$/m);
  assert.match(md.stdout, /^\| First-pass merge rate \| — \|/m);
  const plain = spawnSync('python3', [REPORT], { encoding: 'utf8', env });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^# Roundtable self-iteration metrics$/m);
  assert.ok(!plain.stdout.includes('| KPI |'));
});
