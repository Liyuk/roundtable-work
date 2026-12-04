// rt-gate0 red-green check: a bug-fix PR's new test files must fail on origin/main.
// Fixtures are built in a temp git repo; the fake gh serves the issue JSON from $FAKE_ISSUE and an empty PR list.
// The fake test runner exits 1 when the file contains "fails-on-main" (red on main) and 0 otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const gate0 = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'rt-gate0');
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const FAKE_RUNNER = `
import fs from 'node:fs';
import path from 'node:path';
const file = process.argv.at(-1);
fs.appendFileSync(process.env.RT_TEST_LOG, file + '\\n');
process.exitCode = fs.readFileSync(path.join(process.cwd(), file), 'utf8').includes('fails-on-main') ? 1 : 0;
`;

const FAKE_GH = `#!/bin/sh
case "$1" in
  pr) printf '[]' ;;
  *) printf '%s' "$FAKE_ISSUE" ;;
esac
`;

const NEW_TEST = 'host/test/new.test.mjs';

// main has README.md only; the branch adds NEW_TEST with the given content.
function setup(t, { content, issue = { labels: [{ name: 'type:bug' }], comments: [] } }) {
  const root = mkdtempSync(join(tmpdir(), 'rt-gate0-redgreen-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wt = join(root, 'wt');
  const gateTmp = join(root, 'tmp');
  const log = join(root, 'runs.log');
  mkdirSync(wt);
  mkdirSync(gateTmp);
  writeFileSync(join(root, 'runner.mjs'), FAKE_RUNNER);
  writeFileSync(join(root, 'gh'), FAKE_GH);
  chmodSync(join(root, 'gh'), 0o755);
  git(wt, 'init', '-q');
  writeFileSync(join(wt, 'README.md'), 'base\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'base');
  const base = git(wt, 'rev-parse', 'HEAD');
  git(wt, 'update-ref', 'refs/remotes/origin/main', base);
  mkdirSync(join(wt, 'host', 'test'), { recursive: true });
  writeFileSync(join(wt, NEW_TEST), content);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'head');
  const runner = [process.execPath, join(root, 'runner.mjs')];
  const env = {
    ...process.env,
    RT_GATE0_TEST_CMD: JSON.stringify([process.execPath, '-e', '0']),
    RT_GATE0_RERUN_CMD: JSON.stringify(runner),
    RT_GATE0_FAKE_LOAD: '0',
    RT_GH_REAL: join(root, 'gh'),
    RT_HOME: join(root, 'home'),
    RT_ISSUE_TITLE: 'x',
    RT_TEST_LOG: log,
    FAKE_ISSUE: JSON.stringify(issue),
    TMPDIR: gateTmp,
  };
  const run = () => {
    const r = spawnSync(gate0, [wt, base, '727'], { encoding: 'utf8', env });
    assert.deepEqual(readdirSync(gateTmp).filter((n) => n.startsWith('rt-gate0-')), []);
    const lines = r.stdout.split('\n');
    return {
      out: r.stdout,
      gate: (lines.find((l) => l.startsWith('GATE0:')) || '').replace('GATE0: ', ''),
      failed: (lines.find((l) => l.startsWith('FAILED_CHECKS:')) || '').replace('FAILED_CHECKS: ', ''),
      runs: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
      worktrees: git(wt, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length,
    };
  };
  return { run, wt };
}

test('red-green: bug PR whose new test fails on origin/main passes the check', (t) => {
  const r = setup(t, { content: "// fails-on-main\n" }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.ok(r.out.includes('[PASS] red_green'), r.out);
  assert.ok(!r.out.includes('red_green_missing'), r.out);
  assert.deepEqual(r.runs, [NEW_TEST]);
  assert.equal(r.worktrees, 1, 'origin/main worktree is removed');
});

test('red-green: bug PR whose new test passes on origin/main fails with red_green_missing', (t) => {
  const r = setup(t, { content: "// passes-on-main\n" }).run();
  assert.equal(r.gate, 'fail', r.out);
  assert.equal(r.failed, 'red_green_missing', r.out);
  assert.ok(r.out.includes('[FAIL] red_green_missing'), r.out);
  assert.ok(r.out.includes(NEW_TEST), r.out);
  assert.equal(r.worktrees, 1, 'origin/main worktree is removed');
});

test('red-green: rt-skip-red-green in an issue comment skips the check', (t) => {
  const issue = { labels: [{ name: 'type:bug' }], comments: [{ body: 'Vacuous on purpose. rt-skip-red-green' }] };
  const r = setup(t, { content: "// passes-on-main\n", issue }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.ok(r.out.includes('[info] red_green: skipped'), r.out);
  assert.deepEqual(r.runs, []);
});

test('red-green: non-bug PR with a vacuous new test is skipped and runs nothing extra', (t) => {
  const r = setup(t, { content: "// passes-on-main\n", issue: { labels: [{ name: 'enhancement' }], comments: [] } }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.ok(r.out.includes('[PASS] red_green: not a bug fix; skipped'), r.out);
  assert.deepEqual(r.runs, []);
});
