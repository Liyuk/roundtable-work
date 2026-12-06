// Resume and terminal-state sweeps (#650): an owner comment re-opens a terminal issue, a failed issue is requeued once or parked,
// and ready-to-merge issues whose PR is gone are closed (merged without Closes) or requeued (closed unmerged).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sched = join(dirname(fileURLToPath(import.meta.url)), '..', 'rt-sched.py');

const issue = (number, labels = []) => ({ number, title: `[T] task ${number}`, body: 'body', labels: labels.map((name) => ({ name })), createdAt: '2026-01-01T00:00:00Z' });
const OWNER_COMMENT = { author: { login: 'test-owner' }, createdAt: '2026-06-01T00:00:00Z', body: 'please resume' };

const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_GH_LOG"
case "$1 $2" in
  "issue list") case "$*" in *"--state all"*) echo "$ALL_ISSUES";; *) echo "$OPEN_ISSUES";; esac;;
  "issue view") echo "$COMMENTS";;
  "issue comment") cat >> "$FAKE_GH_LOG";;
  "pr list") case "$*" in *"--state merged"*) echo "$MERGED_PRS";; *"--state closed"*) echo "$CLOSED_PRS";; *) [ -n "$OPEN_PRS_FAIL" ] && { echo "boom" >&2; exit 1; }; echo "$OPEN_PRS";; esac;;
  "run list") echo '[]';;
esac
`;

// Writes the status rows and per-issue state, then runs one live Sched cycle (RT_WORKERS=0: nothing is claimed).
function cycle(t, home, { status = {}, state = {}, issues = [], allIssues = [], children = {}, comments = [], openPrs = [], mergedPrs = [], closedPrs = [], openPrsFail = false }) {
  if (!home) {
    home = mkdtempSync(join(tmpdir(), 'rt-sweeps-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
  }
  const fakegh = join(home, 'fakegh');
  writeFileSync(fakegh, FAKE_GH, { mode: 0o755 });
  writeFileSync(join(home, 'config.env'), 'RT_WORKERS=0\nRT_OWNER=test-owner\nRT_REPO=test/repo\n');
  writeFileSync(join(home, 'status.tsv'), Object.entries(status).map(([n, [st, detail]]) => `${n}\t${st}\t0\t2026-01-01 00:00:00 UTC\t${detail}\n`).join(''));
  mkdirSync(join(home, 'state', 'issues'), { recursive: true });
  for (const [n, d] of Object.entries(state)) writeFileSync(join(home, 'state', 'issues', `${n}.json`), JSON.stringify(d));
  mkdirSync(join(home, 'state', 'children'), { recursive: true });
  for (const [n, kids] of Object.entries(children)) writeFileSync(join(home, 'state', 'children', n), kids.join('\n') + '\n');
  const gh = join(home, 'gh.log');
  rmSync(gh, { force: true });
  const env = {
    ...process.env,
    RT_HOME: home, RT_GH_REAL: fakegh, FAKE_GH_LOG: gh, PYTHONDONTWRITEBYTECODE: '1',
    ALL_ISSUES: JSON.stringify(allIssues), OPEN_ISSUES: JSON.stringify(issues), COMMENTS: JSON.stringify({ comments }),
    MERGED_PRS: JSON.stringify(mergedPrs), CLOSED_PRS: JSON.stringify(closedPrs), OPEN_PRS: JSON.stringify(openPrs),
    OPEN_PRS_FAIL: openPrsFail ? '1' : '',
  };
  const py = `import importlib.util, sys
spec = importlib.util.spec_from_file_location("rt_sched", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.Sched(False, True).cycle()
`;
  const r = spawnSync('python3', ['-c', py, sched], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const st = {};
  for (const line of readFileSync(join(home, 'status.tsv'), 'utf8').split('\n').filter(Boolean)) {
    const [n, state_, , , detail] = line.split('\t');
    st[n] = { state: state_, detail };
  }
  return { home, status: st, gh: readFileSync(gh, 'utf8') };
}

test('an owner comment on a done ready-to-merge issue re-opens it (#650 case 1)', (t) => {
  const { status, gh } = cycle(t, null, {
    issues: [issue(1, ['rt:ready-to-merge'])],
    status: { 1: ['done', 'no PR needed'] },
    comments: [OWNER_COMMENT],
  });
  assert.equal(status[1].state, 'queued');
  assert.match(gh, /issue edit 1 .*--remove-label rt:ready-to-merge/);
});

test('an error with an internal cause is requeued once, then parked with rt:blocked (#650 case 2)', (t) => {
  const first = cycle(t, null, { issues: [issue(2)], status: { 2: ['error', 'worker exited rc=-15 without a final state'] } });
  assert.equal(first.status[2].state, 'queued');
  assert.match(first.status[2].detail, /requeued by the sweep/);
  assert.doesNotMatch(first.gh, /rt:blocked/);

  const second = cycle(t, first.home, { issues: [issue(2)], status: { 2: ['error', 'worker exited rc=-15 without a final state'] } });
  assert.equal(second.status[2].state, 'error');
  assert.match(second.gh, /issue edit 2 .*--add-label rt:blocked/);
  assert.match(second.gh, /<!-- rt:blocked -->/);
});

test('a ready-to-merge issue whose PR merged without Closes is closed by the sweep (#650 case 3)', (t) => {
  const { status, gh } = cycle(t, null, {
    issues: [issue(3, ['rt:ready-to-merge'])],
    mergedPrs: [{ number: 30, headRefName: 'rt/3-pi', body: 'no closing keyword' }],
  });
  assert.match(gh, /issue close 3 /);
  assert.equal(status[3].state, 'done');
  assert.equal(status[3].detail, 'merged without Closes; closed by sweep');
});

test('a ready-to-merge issue whose PR was closed unmerged is requeued (#650 case 4)', (t) => {
  const { status, gh } = cycle(t, null, {
    issues: [issue(4, ['rt:ready-to-merge'])],
    closedPrs: [{ number: 40, headRefName: 'rt/4-pi', body: '' }],
  });
  assert.equal(status[4].state, 'queued');
  assert.match(gh, /issue edit 4 .*--remove-label rt:ready-to-merge/);
  assert.doesNotMatch(gh, /issue close 4 /);
});

test('a failed open-PR read does not close a merged-without-Closes issue (#650 case 5)', (t) => {
  const { status, gh } = cycle(t, null, {
    issues: [issue(7, ['rt:ready-to-merge'])],
    status: { 7: ['done', 'merged'] },
    mergedPrs: [{ number: 70, headRefName: 'rt/7-pi', body: 'no closing keyword' }],
    openPrsFail: true,
  });
  assert.doesNotMatch(gh, /issue close 7 /);
  assert.equal(status[7].state, 'done');
  assert.equal(status[7].detail, 'merged');
});

const closed = (number) => ({ number, title: `[T] sub ${number}`, body: '', labels: [], state: 'CLOSED', createdAt: '2026-01-01T00:00:00Z' });

test('an owner comment on a done rt:hold issue does not remove the hold or re-open it (owner-hold 2c)', (t) => {
  const { status, gh } = cycle(t, null, {
    issues: [issue(5, ['rt:hold'])],
    status: { 5: ['done', 'no PR needed'] },
    comments: [OWNER_COMMENT],
  });
  assert.equal(status[5].state, 'done');
  assert.doesNotMatch(gh, /issue edit 5 /);
});

test('an owner comment on a done rt:owner issue does not re-open it (owner-hold 2c)', (t) => {
  const { status, gh } = cycle(t, null, {
    issues: [issue(6, ['rt:owner'])],
    status: { 6: ['done', 'no PR needed'] },
    comments: [OWNER_COMMENT],
  });
  assert.equal(status[6].state, 'done');
  assert.doesNotMatch(gh, /issue edit 6 /);
});

test('the loop-set hold of a decomposed parent is released once all children are closed (owner-hold 2a)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sweeps-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { status, gh } = cycle(t, home, {
    issues: [issue(7, ['rt:hold'])],
    allIssues: [closed(8)],
    children: { 7: [8] },
    status: { 7: ['held', 'decomposed into #8'] },
  });
  assert.equal(status[7].state, 'queued');
  assert.match(gh, /issue edit 7 .*--remove-label rt:hold/);
});

test('an owner-re-applied hold on a decomposed parent is kept when its children are closed (owner-hold 2a)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sweeps-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { status, gh } = cycle(t, home, {
    issues: [issue(9, ['rt:hold'])],
    allIssues: [closed(10)],
    children: { 9: [10] },
    status: { 9: ['queued', 'resumed after owner reply'] },
  });
  assert.equal(status[9].state, 'queued');
  assert.doesNotMatch(gh, /issue edit 9 /);
  assert.equal(existsSync(join(home, 'state', 'supervisor', '9')), false);
});

test('a hold with no loop record (older state) is kept when its children are closed (owner-hold 2a)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sweeps-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { gh } = cycle(t, home, { issues: [issue(11, ['rt:hold'])], allIssues: [closed(12)], children: { 11: [12] } });
  assert.doesNotMatch(gh, /issue edit 11 /);
});

test('an open rt:owner issue left in an error state is not parked with rt:blocked (owner-hold 2e)', (t) => {
  const { gh } = cycle(t, null, {
    issues: [issue(13, ['rt:owner'])],
    status: { 13: ['error', 'worker exited rc=1'] },
  });
  assert.doesNotMatch(gh, /rt:blocked/);
});
