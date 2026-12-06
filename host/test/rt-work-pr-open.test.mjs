// rt-work.sh open-PR step: a pushed branch with no PR is opened by the worker; a failed open is the finding; blocked reasons are not cut. Local bare origin, stub gh, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'rt-work.sh'), 'utf8');
const fn = (name) => script.match(new RegExp(`^${name}\\(\\)\\{[\\s\\S]*?^\\}$`, 'm'))[0];
const helpers = ['owner_run', 'pr_link', 'pr_title', 'branch_pushed', 'open_pr', 'need_fix', 'block_issue'].map(fn).join('\n');
const harness = `set -uo pipefail
n=791; wake=0; BRANCH=rt/791-pi; RT_REPO=o/r; ISSUE_TITLE="\${ISSUE_TITLE:-title}"; ISSUE_LABELS="\${ISSUE_LABELS:-}"; ISSUE_BODY="\${ISSUE_BODY:-}"; FIX_MAX=2; OPUS_FIX_MAX=1
has_label(){ printf '%s\n' "$ISSUE_LABELS" | grep -qx "$1"; }
log(){ :; }; release(){ :; }; setstatus(){ :; }; label(){ :; }; stopped(){ false; }
write_supervisor(){ echo "SUPERVISOR: $*"; }
cget(){ case $1 in fix_n) echo "$FIX_N";; opus_fix_n) echo 1;; *) echo 0;; esac; }
cinc(){ echo "$1" >>"$CINC_LOG"; echo 1; }
gh_comment(){ cp "$4" "$CMT"; }
${helpers}
`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-pr-open-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const seed = join(dir, 'seed'), origin = join(dir, 'origin.git'), wt = join(dir, 'wt');
  git(dir, 'init', '-q', '-b', 'main', seed);
  writeFileSync(join(seed, 'a'), 'a'); git(seed, 'add', 'a'); git(seed, 'commit', '-q', '-m', 'a');
  git(dir, 'clone', '-q', '--bare', seed, origin);
  git(dir, 'clone', '-q', origin, wt);
  git(wt, 'checkout', '-q', '-b', 'rt/791-pi');
  writeFileSync(join(wt, 'b'), 'b'); git(wt, 'add', 'b'); git(wt, 'commit', '-q', '-m', 'b');

  const bin = join(dir, 'gh');
  writeFileSync(bin, '#!/usr/bin/env bash\necho "$@" >>"$GH_ARGS"\nif [ -n "${GH_FAIL:-}" ]; then echo "GraphQL: Resource not accessible by integration (createPullRequest)" >&2; exit 1; fi\necho https://example.invalid/pull/1\n');
  chmodSync(bin, 0o755);
  const home = join(dir, 'home');
  mkdirSync(join(home, 'logs'), { recursive: true });
  const run = (body, extra = {}) => spawnSync('bash', ['-c', `${harness}WT="$1"\n${body}`, 'x', wt], {
    encoding: 'utf8',
    env: { ...env, RT_HOME: home, GH: bin, GH_ARGS: join(dir, 'gh-args'), CINC_LOG: join(dir, 'cinc'), CMT: join(dir, 'cmt'), FIX_N: '0', ...extra },
  });
  return { wt, git, dir, home, run };
}

test('a pushed branch is detected and an unpushed one is not', (t) => {
  const f = fixture(t);
  assert.equal(f.run('branch_pushed && echo PUSHED || echo NOT').stdout.trim(), 'NOT');
  f.git(f.wt, 'push', '-q', 'origin', 'rt/791-pi');
  assert.equal(f.run('branch_pushed && echo PUSHED').stdout.trim(), 'PUSHED');
});

test('case A: failing pr create -> the gh error is the finding, and no fix round is spent by the open itself', (t) => {
  const f = fixture(t);
  const r = f.run('open_pr; echo "RC=$?"; echo "ERR=$OPEN_PR_ERR"', { GH_FAIL: '1' });
  assert.match(r.stdout, /^RC=1$/m);
  assert.match(r.stdout, /^ERR=gh pr create exited 1: GraphQL: Resource not accessible/m);
  assert.equal(existsSync(join(f.dir, 'cinc')), false);
  assert.match(readFileSync(join(f.home, 'logs', 'workers.log'), 'utf8'), /Resource not accessible/);
});

test('case A (fix round): the real open error is the finding passed to a single fix round', (t) => {
  const f = fixture(t);
  const r = f.run('open_pr || need_fix "$OPEN_PR_ERR" no-downgrade', { GH_FAIL: '1' });
  assert.match(r.stdout, /^SUPERVISOR: Gate findings \(fix round/m);
  assert.match(r.stdout, /exited 1: GraphQL: Resource not accessible/);
  assert.equal(readFileSync(join(f.dir, 'cinc'), 'utf8'), 'fix_n\n');
});

test('case B: succeeding pr create -> no fix round is used and the PR is created for the branch', (t) => {
  const f = fixture(t);
  const r = f.run('open_pr; echo "RC=$?"');
  assert.match(r.stdout, /^RC=0$/m);
  assert.equal(existsSync(join(f.dir, 'cinc')), false);
  assert.match(readFileSync(join(f.dir, 'gh-args'), 'utf8'), /^pr create -R o\/r --base main --head rt\/791-pi --title title --body Closes #791$/m);
});

test('case C: a long reason reaches the rt:blocked comment in full', (t) => {
  const f = fixture(t);
  const tail = 'END-OF-FINDINGS';
  const long = `${'finding text '.repeat(60)}${tail}`;
  f.run(`FIX_N=2; need_fix "${long}" no-downgrade`);
  const comment = readFileSync(join(f.dir, 'cmt'), 'utf8');
  assert.ok(long.length > 500);
  assert.ok(comment.includes(tail));
  assert.ok(comment.includes(long));
});

test('owner-run issues (rt:owner/rt:hold label or an unchecked owner-run task) open the PR with Part of, never a closing keyword', (t) => {
  const f = fixture(t);
  const open = (extra) => { f.run('open_pr', extra); return readFileSync(join(f.dir, 'gh-args'), 'utf8'); };
  assert.match(open({ ISSUE_LABELS: 'rt:owner' }), /^pr create -R o\/r --base main --head rt\/791-pi --title title --body Part of #791$/m);
  assert.match(open({ ISSUE_LABELS: 'type:feature\nrt:hold' }), /--body Part of #791$/m);
  assert.match(open({ ISSUE_BODY: '## Acceptance\n- [ ] Rotate the deploy key (owner-run)\n' }), /--body Part of #791$/m);
});

test('owner-run title that names a closing keyword is rewritten to Part of; a plain title is kept', (t) => {
  const f = fixture(t);
  f.run('open_pr', { ISSUE_LABELS: 'rt:owner', ISSUE_TITLE: '[RT-806] Fixes #791 and closes #12 later' });
  assert.match(readFileSync(join(f.dir, 'gh-args'), 'utf8'), /--title \[RT-806\] Part of #791 and Part of #12 later --body Part of #791$/m);
});

test('a checked owner-run task, or an unchecked task without the tag, does not make the issue owner-run', (t) => {
  const f = fixture(t);
  f.run('open_pr', { ISSUE_BODY: '- [x] Rotate the key (owner-run)\n- [ ] Write docs\n' });
  assert.match(readFileSync(join(f.dir, 'gh-args'), 'utf8'), /--body Closes #791$/m);
});
