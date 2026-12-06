// Terminal outcome "satisfied on main, no PR" (#761): DECISION done with line 2 `no-pr` or `satisfied` closes a leaf issue
// without the PR gate when the branch has no open PR and no commits ahead of base. Fake gh and git only; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');

const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$H/gh.log"
case "$1 $2" in
  "pr list") printf '%s' "$PR_OPEN";;
esac
`;
const FAKE_GIT = `#!/usr/bin/env bash
echo "$*" >> "$H/git.log"
case "$*" in *"rev-list --count"*) printf '%s\\n' "$AHEAD";; esac
`;

// Extracts the real satisfied_no_pr and handle_done from rt-work.sh; the side effects are stubs that log to $H/out.
const HARNESS = `set -uo pipefail
n=761; wake=1; BASE=main; BRANCH=rt/761-pi; WT="$H/wt"; RT_REPO=example/repo; GH="$H/fakegh"; STATE="$H/state"; SD="$H/sd"
mkdir -p "$STATE" "$SD" "$WT"
printf '%s\\n' 'done' "$LINE2" 'verified on main: the feature exists' >"$SD/DECISION"
log(){ :; }; release(){ echo release >>"$H/out"; }; gate_pipeline(){ echo gate >>"$H/out"; return 0; }
label(){ echo "label $*" >>"$H/out"; }
say(){ echo "say $1 $2" >>"$H/out"; }
setstatus(){ echo "status $*" >>"$H/out"; }
eval "$(sed -n '/^satisfied_no_pr(){/,/^}/p;/^handle_done(){/,/^}/p' "$RT_WORK")"
handle_done; echo "rc=$?" >>"$H/out"
`;

function run(t, { line2, prOpen = '', ahead = '0' }) {
  const h = mkdtempSync(join(tmpdir(), 'rt-satisfied-'));
  t.after(() => rmSync(h, { recursive: true, force: true }));
  const bin = join(h, 'bin');
  mkdirSync(bin);
  writeFileSync(join(h, 'fakegh'), FAKE_GH, { mode: 0o755 });
  writeFileSync(join(bin, 'git'), FAKE_GIT, { mode: 0o755 });
  const r = spawnSync('bash', [], {
    input: HARNESS,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, H: h, RT_WORK: join(hostDir, 'rt-work.sh'), LINE2: line2, PR_OPEN: prOpen, AHEAD: ahead },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const read = (f) => { try { return readFileSync(join(h, f), 'utf8'); } catch { return ''; } };
  return { out: read('out'), gh: read('gh.log') };
}

test('marker no-pr, no open PR, zero commits ahead: issue closed, labels removed, no gate run (#761)', (t) => {
  const { out, gh } = run(t, { line2: 'no-pr', ahead: '0' });
  assert.match(gh, /^issue close 761 -R example\/repo$/m);
  assert.match(out, /^say issue 761$/m);
  assert.match(out, /^label issue 761 rm rt:ready-to-merge$/m);
  assert.match(out, /^label issue 761 rm rt:running$/m);
  assert.match(out, /^status 761 done 1 satisfied on main, no PR \(closed\)$/m);
  assert.doesNotMatch(out, /^gate$/m);
  assert.match(out, /^rc=1$/m);
});

test('marker satisfied, no open PR, zero commits ahead: closed without the gate (#761)', (t) => {
  const { out, gh } = run(t, { line2: 'satisfied (evidence: verified on main)', ahead: '0' });
  assert.match(gh, /^issue close 761 /m);
  assert.doesNotMatch(out, /^gate$/m);
});

test('marker present but branch has commits ahead of base: gate path taken, issue not closed (#761)', (t) => {
  const { out, gh } = run(t, { line2: 'satisfied', ahead: '2' });
  assert.doesNotMatch(gh, /issue close/);
  assert.doesNotMatch(out, /^status 761 done 1 satisfied on main/m);
  assert.match(out, /^gate$/m);
});

test('marker present, zero commits ahead, but an open PR exists: gate path taken, issue not closed (#761)', (t) => {
  const { out, gh } = run(t, { line2: 'satisfied', prOpen: '9', ahead: '0' });
  assert.doesNotMatch(gh, /issue close/);
  assert.match(out, /^gate$/m);
});
