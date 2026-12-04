// Gate 0 diff-size guard and upstream origin/main baseline attribution of failing tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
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

// Same fake test command as rt-gate0-flaky.test.mjs: call N follows plan[N] (last entry repeats).
const FAKE = `
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2];
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
const cf = path.join(dir, 'count');
const n = fs.existsSync(cf) ? Number(fs.readFileSync(cf, 'utf8')) : 0;
fs.writeFileSync(cf, String(n + 1));
const act = plan[Math.min(n, plan.length - 1)];
if (act.hang) setTimeout(() => {}, 10000);
const file = path.join(process.cwd(), 'host/test/a.test.mjs');
let out = '';
for (const name of act.fail || []) out += '  \\u2716 ' + name + ' (12ms)\\n  test at ' + file + ':3:1\\n';
if (!act.fail) out += '  \\u2714 case ok (1ms)\\n';
else out += '\\u2716 failing tests:\\n\\n' + (act.fail || []).map((n) => 'test at ' + file + ':3:1\\n\\u2716 ' + n + ' (12ms)\\n').join('');
process.stdout.write(out);
process.exitCode = act.rc ?? (act.fail ? 1 : 0);
`;

// Fake gh: `pr list` returns one PR whose body is $FAKE_PR_BODY; any other call returns an issue.
const FAKE_GH = `#!/bin/sh
case "$1" in
  pr) printf '[{"number":1,"title":"t","body":"%s"}]' "$FAKE_PR_BODY" ;;
  *) printf '{"title":"x","body":""}' ;;
esac
`;

const FAIL_A = { rc: 1, fail: ['case A'] };
const OK = { rc: 0 };
const HANG = { hang: true };

// PR: README.md added empty (a changed file, no +/- lines), big.txt loses `del` lines and gains `add` lines (net deletions = del - add).
// touchTest: PR also modifies host/test/a.test.mjs (the file the fake reports as failing).
function setup(t, { plan, del = 0, add = 0, touchTest = false, env = {}, origin = true }) {
  const root = mkdtempSync(join(tmpdir(), 'rt-gate0-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wt = join(root, 'wt');
  const fakeDir = join(root, 'fake');
  const gateTmp = join(root, 'tmp');
  const rtHome = join(root, 'home');
  mkdirSync(join(wt, 'host', 'test'), { recursive: true });
  mkdirSync(join(wt, 'scripts'));
  mkdirSync(fakeDir);
  mkdirSync(gateTmp);
  const baseBig = Array.from({ length: 50 }, (_, i) => `L${i}\n`).join('');
  writeFileSync(join(wt, 'big.txt'), baseBig);
  writeFileSync(join(wt, 'host', 'test', 'a.test.mjs'), "import { test } from 'node:test';\n\ntest('a', () => {});\n");
  writeFileSync(join(wt, 'scripts', 'check.mjs'), 'process.exit(0);\n');
  writeFileSync(join(wt, 'package.json'), '{"scripts":{"test":"node scripts/check.mjs"}}\n');
  git(wt, 'init', '-q');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'base');
  const base = git(wt, 'rev-parse', 'HEAD');
  if (origin) git(wt, 'update-ref', 'refs/remotes/origin/main', base);
  writeFileSync(join(wt, 'README.md'), ''); // changed file with no content lines
  writeFileSync(join(wt, 'big.txt'), Array.from({ length: 50 - del }, (_, i) => `L${i}\n`).join('') + Array.from({ length: add }, (_, i) => `N${i}\n`).join(''));
  if (touchTest) appendFileSync(join(wt, 'host', 'test', 'a.test.mjs'), '// touched\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'head');
  writeFileSync(join(fakeDir, 'plan.json'), JSON.stringify(plan));
  writeFileSync(join(fakeDir, 'fake.mjs'), FAKE);
  writeFileSync(join(root, 'gh'), FAKE_GH);
  chmodSync(join(root, 'gh'), 0o755);
  const fake = [process.execPath, join(fakeDir, 'fake.mjs'), fakeDir];
  const baseEnv = {
    RT_GATE0_TEST_CMD: JSON.stringify(fake),
    RT_GATE0_RERUN_CMD: JSON.stringify(fake),
    RT_GATE0_RERUN_WAIT_S: '0',
    RT_GATE0_RERUN_POLL_S: '0',
    RT_GATE0_FAKE_LOAD: '0',
    RT_GH_REAL: join(root, 'gh'),
    RT_HOME: rtHome,
    RT_ISSUE_TITLE: 'x',
    FAKE_PR_BODY: '',
  };
  const run = () => {
    const r = spawnSync(gate0, [wt, base, '724'], {
      encoding: 'utf8',
      env: { ...process.env, ...baseEnv, TMPDIR: gateTmp, ...env },
    });
    assert.deepEqual(readdirSync(gateTmp).filter((n) => n.startsWith('rt-gate0-')), []);
    const lines = r.stdout.split('\n');
    const cf = join(fakeDir, 'count');
    return {
      status: r.status,
      out: r.stdout,
      failed: (lines.find((l) => l.startsWith('FAILED_CHECKS:')) || '').replace('FAILED_CHECKS: ', ''),
      gate: (lines.find((l) => l.startsWith('GATE0:')) || '').replace('GATE0: ', ''),
      calls: existsSync(cf) ? Number(readFileSync(cf, 'utf8')) : 0,
    };
  };
  return { run, wt, rtHome };
}

// Small thresholds keep the fixtures tiny; defaults (400/1000) are the same code path.
const LIMITS = { RT_GATE0_DELETE_WARN: '5', RT_GATE0_DELETE_FAIL: '10' };

test('diff size: net deletions below warn produce no warning', (t) => {
  const r = setup(t, { plan: [OK], del: 3, env: LIMITS }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.ok(r.out.includes('[PASS] diff_size'), r.out);
  assert.ok(!r.out.includes('WARN diff_size'), r.out);
  assert.ok(r.out.includes('pr_claims: files=2 +0/-3 tests='), r.out);
});

test('diff size: net deletions above warn but below fail only warn', (t) => {
  const r = setup(t, { plan: [OK], del: 7, env: LIMITS }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.equal(r.failed, '');
  assert.ok(r.out.includes('WARN diff_size'), r.out);
});

test('diff size: net deletions above fail fail the gate', (t) => {
  const r = setup(t, { plan: [OK], del: 12, env: LIMITS }).run();
  assert.equal(r.gate, 'fail', r.out);
  assert.equal(r.failed, 'diff_size');
  assert.ok(r.out.includes('[FAIL] diff_size'), r.out);
});

test('diff size: insertions offset deletions (net = deleted - inserted)', (t) => {
  const r = setup(t, { plan: [OK], del: 12, add: 8, env: LIMITS }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.ok(r.out.includes('pr_claims: files=2 +8/-12'), r.out);
  assert.ok(!r.out.includes('[FAIL] diff_size'), r.out);
});

test('diff size: rt-allow-large-delete in PR text opts out of the fail', (t) => {
  const r = setup(t, { plan: [OK], del: 12, env: { ...LIMITS, FAKE_PR_BODY: 'big cleanup rt-allow-large-delete' } }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.equal(r.failed, '');
  assert.ok(r.out.includes('WARN diff_size'), r.out);
});

test('upstream: failing file not modified by PR that also fails on origin/main is upstream_main_red', (t) => {
  const r = setup(t, { plan: [FAIL_A, FAIL_A, FAIL_A] }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.equal(r.failed, '');
  assert.equal(r.calls, 3);
  assert.ok(r.out.includes('upstream_main_red'), r.out);
  assert.ok(r.out.includes('host/test/a.test.mjs'), r.out);
  assert.ok(!r.out.includes('[FAIL] tests'), r.out);
});

test('upstream: failing file that passes on origin/main stays a branch failure', (t) => {
  const r = setup(t, { plan: [FAIL_A, FAIL_A, OK] }).run();
  assert.equal(r.gate, 'fail', r.out);
  assert.equal(r.failed, 'tests');
  assert.ok(r.out.includes('[FAIL] tests'), r.out);
  assert.ok(r.out.includes('rerun: targeted also failed (reproducible)'), r.out);
  assert.ok(!r.out.includes('upstream_main_red'), r.out);
});

test('upstream: failing test file modified by PR is a normal branch failure (no origin/main run)', (t) => {
  const r = setup(t, { plan: [FAIL_A, FAIL_A, FAIL_A], touchTest: true }).run();
  assert.equal(r.gate, 'fail', r.out);
  assert.equal(r.failed, 'tests');
  assert.equal(r.calls, 1);
  assert.ok(!r.out.includes('upstream_main_red'), r.out);
});

test('upstream: temporary origin/main worktree is removed and result is cached per SHA', (t) => {
  const s = setup(t, { plan: [FAIL_A, FAIL_A, FAIL_A] });
  const first = s.run();
  assert.equal(first.gate, 'pass', first.out);
  assert.equal(first.calls, 3);
  assert.equal(git(s.wt, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
  const cache = JSON.parse(readFileSync(join(s.rtHome, 'state', 'gate0-upstream.json'), 'utf8'));
  assert.ok(Object.values(cache).every((v) => v === true), JSON.stringify(cache));
  const second = s.run();
  assert.equal(second.gate, 'pass', second.out);
  assert.equal(second.calls, 5, 'second run reuses the cached origin/main result (no third call)');
});

test('upstream: no origin/main ref means no attribution, normal branch failure', (t) => {
  const r = setup(t, { plan: [FAIL_A, FAIL_A, FAIL_A], origin: false }).run();
  assert.equal(r.gate, 'fail', r.out);
  assert.equal(r.failed, 'tests');
  assert.ok(!r.out.includes('upstream_main_red'), r.out);
});

test('upstream: origin/main run that times out is unknown, branch failure stands and nothing is cached', (t) => {
  const s = setup(t, { plan: [FAIL_A, FAIL_A, HANG], env: { RT_GATE0_TEST_TIMEOUT: '2' } });
  const r = s.run();
  assert.equal(r.gate, 'fail', r.out);
  assert.equal(r.failed, 'tests');
  assert.ok(r.out.includes('[FAIL] tests'), r.out);
  assert.ok(!r.out.includes('upstream_main_red'), r.out);
  assert.ok(!existsSync(join(s.rtHome, 'state', 'gate0-upstream.json')), 'timeout result must not be cached');
});

test('upstream: origin/main exit 127 (missing command) is unknown, branch failure stands', (t) => {
  const r = setup(t, { plan: [FAIL_A, FAIL_A, { rc: 127 }] }).run();
  assert.equal(r.gate, 'fail', r.out);
  assert.equal(r.failed, 'tests');
  assert.ok(!r.out.includes('upstream_main_red'), r.out);
});

test('upstream: a timed-out origin/main run does not hide a later definitive red result', (t) => {
  const s = setup(t, { plan: [FAIL_A, FAIL_A, HANG, FAIL_A, FAIL_A, FAIL_A], env: { RT_GATE0_TEST_TIMEOUT: '2' } });
  const first = s.run();
  assert.equal(first.failed, 'tests', first.out);
  const second = s.run();
  assert.equal(second.gate, 'pass', second.out);
  assert.ok(second.out.includes('upstream_main_red'), second.out);
  assert.equal(second.calls, 6, 'second run re-ran origin/main (no cached unknown)');
});
