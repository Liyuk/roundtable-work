// Idle task sourcing (#555): one real scheduler cycle per case against a fake gh (no GitHub, no network).
// The step runs only when nothing is claimable, the scheduler is live and not held; it labels eligible self-sourced
// issues rt:go under the caps and evidence rules, and writes state/idle-candidates.json for chief.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const sched = join(hostDir, 'rt-sched.py');

const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_GH_LOG"
case "$*" in
  *"issue list"*"--state all"*) echo "$ALL_ISSUES";;
  *"issue list"*) echo "$OPEN_ISSUES";;
  *"issue view"*) echo '{"comments":[]}';;
  *) echo '[]';;
esac
`;

const BODY_OK = '## Evidence\nrun 1 failed\n\nFingerprint: gate1:lint\n\nBench: U3 3 -> 0 (level 2 -> 4) within 7 d\n';
const self = (number, body = BODY_OK, labels = ['rt:self'], extra = {}) =>
  ({ number, title: `[T] self ${number}`, body, labels: labels.map((name) => ({ name })), createdAt: '2026-01-01T00:00:00Z', ...extra });
const NOW_S = Math.floor(Date.now() / 1000);
const repeat = (n, signature, issue) => Array.from({ length: n }, () => ({ source: 'gate', signature, issue, at: NOW_S - 3600 }));

// The day key the scheduler uses (local date, %F).
const today = (() => {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

// One scheduler cycle in a fresh RT_HOME. `open` is the open-issue list; `setup` may write extra state files.
function cycle(t, { open, setup = () => {}, mem = 0, load = 100000 }) {
  const box = mkdtempSync(join(tmpdir(), 'rt-idle-source-'));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const home = join(box, 'rt');
  mkdirSync(join(home, 'state'), { recursive: true });
  writeFileSync(join(box, 'gh'), FAKE_GH, { mode: 0o755 });
  writeFileSync(join(home, 'config.env'), 'RT_REPO=example/repo\nRT_OWNER=owner\nRT_WORKERS=0\n' +
    `RT_MAX_LOAD=${load}\nRT_MIN_MEM_MB=${mem}\nRT_MAX_MEM_PSI=100000\n`);
  writeFileSync(join(home, 'status.tsv'), '');
  setup(home);
  const r = spawnSync('python3', ['-c', `import importlib.util, sys
spec = importlib.util.spec_from_file_location("rt_sched", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.Sched(False, True).cycle()`, sched], {
    env: { ...process.env, RT_CODE_DIR: undefined, RT_HOME: home, RT_GH_REAL: join(box, 'gh'), FAKE_GH_LOG: join(box, 'gh.log'),
      OPEN_ISSUES: JSON.stringify(open), ALL_ISSUES: JSON.stringify(open.map((i) => ({ number: i.number, state: 'OPEN' }))),
      PYTHONDONTWRITEBYTECODE: '1', TMPDIR: box, RTW_STATE_DIR: join(box, 'statedir'), XDG_STATE_HOME: join(box, 'xdg') },
    encoding: 'utf8', timeout: 120000,
  });
  assert.equal(r.status, 0, r.stderr);
  const ghLog = existsSync(join(box, 'gh.log')) ? readFileSync(join(box, 'gh.log'), 'utf8') : '';
  const candPath = join(home, 'state', 'idle-candidates.json');
  return {
    labelled: ghLog.split('\n').filter((l) => l.includes('--add-label rt:go')),
    cands: existsSync(candPath) ? JSON.parse(readFileSync(candPath, 'utf8')).candidates : null,
    home,
  };
}

const writeRecords = (records) => (home) => writeFileSync(join(home, 'state', 'failure-records.jsonl'), records.map((r) => JSON.stringify(r) + '\n').join(''));

test('idle, eligible self-sourced issue with evidence: labelled rt:go; recurring failures become chief candidates', (t) => {
  const r = cycle(t, { open: [self(5)], setup: writeRecords([...repeat(3, 'gate1:lint', 7), ...repeat(2, 'correct:flaky', 8)]) });
  assert.equal(r.labelled.length, 1, 'one label add expected');
  assert.match(r.labelled[0], /issue edit 5 .*--add-label rt:go/);
  assert.deepEqual(r.cands, [
    { source: 'issue', ref: '#5', action: 'labelled', reason: 'evidence complete, under caps' },
    { source: 'gate', ref: 'gate1:lint', action: 'chief', reason: 'recurring: 3 in 7 d', issues: [7] },
  ]);
});

test('self-sourced issue without a Bench line is not labelled rt:go and stays a chief candidate', (t) => {
  const body = '## Evidence\nrun 1 failed\n\nFingerprint: gate1:lint\n';
  const r = cycle(t, { open: [self(5, body)] });
  assert.deepEqual(r.labelled, []);
  assert.deepEqual(r.cands, [{ source: 'issue', ref: '#5', action: 'chief', reason: 'missing Bench' }]);
});

test('self-sourced issue without evidence or fingerprint is not labelled rt:go', (t) => {
  const body = 'Bench: U3 3 -> 0 (level 2 -> 4) within 7 d\n';
  const r = cycle(t, { open: [self(5, body)] });
  assert.deepEqual(r.labelled, []);
  assert.deepEqual(r.cands, [{ source: 'issue', ref: '#5', action: 'chief', reason: 'missing evidence, fingerprint' }]);
});

test('daily cap: 3 self-sourced labels already today, so no fourth is labelled', (t) => {
  const r = cycle(t, { open: [self(5)], setup: (home) => writeFileSync(join(home, 'state', 'idle-scan.json'), JSON.stringify({ day: today, labelled: 3 })) });
  assert.deepEqual(r.labelled, []);
  assert.deepEqual(r.cands, [{ source: 'issue', ref: '#5', action: 'chief', reason: 'daily cap 3 reached' }]);
});

test('open cap: 5 other open self-sourced issues, so the candidate is not labelled', (t) => {
  const others = [11, 12, 13, 14, 15].map((n) => self(n, 'x', ['rt:self', 'rt:blocked']));
  const r = cycle(t, { open: [self(5), ...others] });
  assert.deepEqual(r.labelled, []);
  assert.deepEqual(r.cands.find((c) => c.ref === '#5'), { source: 'issue', ref: '#5', action: 'chief', reason: 'open cap 5 reached' });
});

test('a claimable issue exists: the idle step does not run (no candidate file, nothing labelled)', (t) => {
  const claimable = { number: 6, title: '[T] ready', body: '', labels: [{ name: 'rt:go' }], createdAt: '2026-01-01T00:00:00Z' };
  const r = cycle(t, { open: [self(5), claimable], setup: writeRecords(repeat(3, 'gate1:lint', 7)) });
  assert.deepEqual(r.labelled, []);
  assert.equal(r.cands, null);
});

test('frozen scheduler (STOP file): the idle step does not run', (t) => {
  const r = cycle(t, { open: [self(5)], setup: (home) => writeFileSync(join(home, 'STOP'), '') });
  assert.deepEqual(r.labelled, []);
  assert.equal(r.cands, null);
});

// Holds by load, not memory: os.getloadavg works on macOS and Linux, /proc/meminfo does not exist on macOS (mem fails open).
test('resource hold explains the idle: the idle step does not run', (t) => {
  const r = cycle(t, { open: [self(5)], load: -1 });
  assert.deepEqual(r.labelled, []);
  assert.equal(r.cands, null);
});

test('malformed failure records are skipped and counted: the valid ones still drive the recurring candidate', (t) => {
  const lines = [
    '{"source": "gate", "signature": "gate1:lint", "issue": 7, "at": ' + (NOW_S - 3600) + '}',
    '{not json',
    '{"source": "gate", "signature": "gate1:lint", "issue": 7}',
    '{"source": "gate", "signature": "gate1:lint", "issue": 7, "at": "yesterday"}',
    '{"source": "gate", "signature": "gate1:lint", "issue": 7, "at": ' + (NOW_S - 3600) + '}',
    '{"source": "gate", "signature": "gate1:lint", "issue": 7, "at": ' + (NOW_S - 3600) + '}',
  ];
  const r = cycle(t, { open: [], setup: (home) => writeFileSync(join(home, 'state', 'failure-records.jsonl'), lines.join('\n') + '\n') });
  assert.deepEqual(r.cands, [{ source: 'gate', ref: 'gate1:lint', action: 'chief', reason: 'recurring: 3 in 7 d', issues: [7] }]);
  assert.match(readFileSync(join(r.home, 'logs', 'sched.log'), 'utf8'), /idle scan: skipped 3 malformed failure record\(s\)/);
});

test('well-formed JSON with wrongly typed fields is skipped: the scan completes and the valid records still count', (t) => {
  const good = (extra) => JSON.stringify({ source: 'gate', signature: 'gate1:lint', issue: 7, at: NOW_S - 3600, ...extra });
  const lines = [
    good({}), good({}), good({}),
    JSON.stringify({ source: 'gate', signature: ['x'], issue: null, at: NOW_S - 3600 }),
    JSON.stringify({ source: { a: 1 }, signature: 'gate1:lint', issue: 7, at: NOW_S - 3600 }),
    JSON.stringify({ source: 'gate', signature: 'gate1:lint', issue: [7], at: NOW_S - 3600 }),
    good({ issue: '7' }),
    good({ at: true }),
    '{"source": "gate", "signature": "gate1:lint", "issue": 7, "at": NaN}',
    '{"source": "gate", "signature": "gate1:lint", "issue": 7, "at": Infinity}',
    '{"source": "gate", "signature": "gate1:lint", "issue": 7, "at": -Infinity}',
  ];
  const r = cycle(t, { open: [], setup: (home) => writeFileSync(join(home, 'state', 'failure-records.jsonl'), lines.join('\n') + '\n') });
  assert.deepEqual(r.cands, [{ source: 'gate', ref: 'gate1:lint', action: 'chief', reason: 'recurring: 3 in 7 d', issues: [7] }]);
  assert.match(readFileSync(join(r.home, 'logs', 'sched.log'), 'utf8'), /idle scan: skipped 8 malformed failure record\(s\)/);
});
