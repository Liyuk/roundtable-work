// Gate 0 `tests` check: a failure counts only when a targeted/full rerun on a quiet host reproduces it.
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

// Fake test command: call N (shared counter across test/rerun/check calls) follows plan[N] (last entry repeats).
// Actions: {rc, fail: [names]} prints spec-like output; {hang: true} sleeps past the timeout.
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
else {
  const file = path.join(process.cwd(), 'host/test/a.test.mjs');
  let out = '';
  for (const name of act.fail || []) out += '  \\u2716 ' + name + ' (12ms)\\n  test at ' + file + ':3:1\\n';
  if (!act.fail) out += '  \\u2714 case ok (1ms)\\n';
  else out += '\\u2716 failing tests:\\n\\n' + (act.fail || []).map((n) => 'test at ' + file + ':3:1\\n\\u2716 ' + n + ' (12ms)\\n').join('');
  process.stdout.write(out);
  process.exitCode = act.fail ? 1 : 0;
}
`;

function setup(t, { plan, touchTest = false, env = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'rt-gate0-flaky-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wt = join(root, 'wt');
  const fakeDir = join(root, 'fake');
  const gateTmp = join(root, 'tmp');
  mkdirSync(join(wt, 'host', 'test'), { recursive: true });
  mkdirSync(join(wt, 'scripts'));
  mkdirSync(fakeDir);
  mkdirSync(gateTmp);
  writeFileSync(join(wt, 'host', 'test', 'a.test.mjs'), "import { test } from 'node:test';\n\ntest('a', () => {});\n");
  writeFileSync(join(wt, 'scripts', 'check.mjs'), 'process.exit(0);\n');
  writeFileSync(join(wt, 'package.json'), '{"scripts":{"test":"node scripts/check.mjs"}}\n');
  git(wt, 'init', '-q');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'base');
  const base = git(wt, 'rev-parse', 'HEAD');
  writeFileSync(join(wt, 'README.md'), 'change\n');
  if (touchTest) appendFileSync(join(wt, 'host', 'test', 'a.test.mjs'), '// touched\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'head');
  writeFileSync(join(fakeDir, 'plan.json'), JSON.stringify(plan));
  writeFileSync(join(fakeDir, 'fake.mjs'), FAKE);
  const fake = [process.execPath, join(fakeDir, 'fake.mjs'), fakeDir];
  const cmd = (argv) => JSON.stringify(argv);
  const baseEnv = {
    RT_GATE0_TEST_CMD: cmd(fake),
    RT_GATE0_RERUN_CMD: cmd(fake),
    RT_GATE0_RERUN_WAIT_S: '0',
    RT_GATE0_RERUN_POLL_S: '0',
    RT_GATE0_FAKE_LOAD: '0', // pin load so the box's real load does not affect the stable-host cases
    RT_GH_REAL: join(root, 'no-gh'),
    RT_ISSUE_TITLE: 'x',
  };
  const run = () => {
    const r = spawnSync(gate0, [wt, base, '720'], {
      encoding: 'utf8',
      env: { ...process.env, ...baseEnv, TMPDIR: gateTmp, ...env },
    });
    assert.deepEqual(readdirSync(gateTmp).filter((n) => n.startsWith('rt-gate0-')), []);
    const lines = r.stdout.split('\n');
    const cf = join(fakeDir, 'count');
    const calls = existsSync(cf) ? Number(readFileSync(cf, 'utf8')) : 0;
    return {
      status: r.status,
      out: r.stdout,
      tests: lines.filter((l) => /tests|✖|FAIL\]/.test(l) && !/^\[PASS\] (privacy|frozen|direction|test-weakening)/.test(l)),
      failed: (lines.find((l) => l.startsWith('FAILED_CHECKS:')) || '').replace('FAILED_CHECKS: ', ''),
      gate: (lines.find((l) => l.startsWith('GATE0:')) || '').replace('GATE0: ', ''),
      calls,
    };
  };
  return { run, root, fakeDir };
}

const FAIL_A = { rc: 1, fail: ['case A'] };
const OK = { rc: 0 };

test('pass first try: tests passes with one tests-host line and no rerun', (t) => {
  const r = setup(t, { plan: [OK] }).run();
  assert.equal(r.gate, 'pass');
  assert.equal(r.calls, 1);
  assert.equal(r.out.split('tests-host:').length - 1, 1);
  assert.ok(r.out.includes('[PASS] tests'));
  assert.ok(!r.out.includes('tests-rerun'));
});

test('fail then pass on targeted rerun: GATE0 passes and tests-flaky names the test and file', (t) => {
  const r = setup(t, { plan: [FAIL_A, OK] }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.equal(r.failed, '');
  assert.ok(r.out.includes('tests-rerun: mode=targeted reason=flaky attempts=1'), r.out);
  assert.ok(r.out.includes('tests-flaky: case A (host/test/a.test.mjs)'), r.out);
});

test('fail twice: [FAIL] tests reports reproducible rerun with the failing line', (t) => {
  const r = setup(t, { plan: [FAIL_A, FAIL_A] }).run();
  assert.equal(r.gate, 'fail');
  assert.equal(r.failed, 'tests');
  assert.ok(r.out.includes('[FAIL] tests'));
  assert.ok(r.out.includes('rerun: targeted also failed (reproducible)'), r.out);
  assert.ok(r.out.includes('✖ case A — host/test/a.test.mjs'), r.out);
});

test('failing test file modified by the PR is never rerun-forgiven', (t) => {
  const r = setup(t, { plan: [FAIL_A, OK], touchTest: true }).run();
  assert.equal(r.gate, 'fail');
  assert.equal(r.calls, 1);
  assert.ok(r.out.includes('rerun skipped: failing test file(s) modified by this PR'), r.out);
});

test('more than RT_GATE0_RERUN_MAX_FAILS failures on a stable host: no rerun', (t) => {
  const fail6 = { rc: 1, fail: ['a', 'b', 'c', 'd', 'e', 'f'] };
  const r = setup(t, { plan: [fail6, OK] }).run();
  assert.equal(r.gate, 'fail');
  assert.equal(r.calls, 1);
  assert.ok(!r.out.includes('tests-rerun'), r.out);
});

test('more than MAX_FAILS failures on a loaded host: full rerun', (t) => {
  const fail6 = { rc: 1, fail: ['a', 'b', 'c', 'd', 'e', 'f'] };
  const r = setup(t, { plan: [fail6, OK], env: { RT_GATE0_FAKE_LOAD: '20' } }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.equal(r.calls, 2);
  assert.ok(r.out.includes('tests-rerun: mode=full reason=loaded attempts=1'), r.out);
});

test('timeout on a skewed host: full rerun passes', (t) => {
  const r = setup(t, { plan: [{ hang: true }, OK], env: { RT_GATE0_TEST_TIMEOUT: '2', RT_GATE0_FAKE_SKEW_S: '600' } }).run();
  assert.equal(r.gate, 'pass', r.out);
  assert.equal(r.calls, 2);
  assert.ok(r.out.includes('tests-rerun: mode=full reason=timeout attempts=1'), r.out);
});

test('timeout on a stable host: fails without rerun', (t) => {
  const r = setup(t, { plan: [{ hang: true }, OK], env: { RT_GATE0_TEST_TIMEOUT: '2' } }).run();
  assert.equal(r.gate, 'fail');
  assert.equal(r.calls, 1);
  assert.ok(r.out.includes('npm test exit timeout'), r.out);
  assert.ok(!r.out.includes('tests-rerun'));
});

test('RT_GATE0_RERUNS=0 keeps the legacy fail-on-first-failure behaviour', (t) => {
  const r = setup(t, { plan: [FAIL_A, OK], env: { RT_GATE0_RERUNS: '0' } }).run();
  assert.equal(r.gate, 'fail');
  assert.equal(r.calls, 1);
  assert.ok(r.out.includes('npm test exit 1'), r.out);
  assert.ok(!r.out.includes('reproducible'));
});

test('invalid RT_GATE0_TEST_CMD JSON: tests-config line and default npm test used', (t) => {
  const r = setup(t, { plan: [OK], env: { RT_GATE0_TEST_CMD: 'not json' } }).run();
  assert.ok(r.out.includes('[info] tests-config: invalid RT_GATE0_TEST_CMD, using default'), r.out);
  assert.equal(r.calls, 0);
  assert.ok(r.out.includes('[PASS] tests'));
});

test('no rt-gate0-* temp dirs remain after a rerun scenario', (t) => {
  const s = setup(t, { plan: [{ hang: true }, OK], env: { RT_GATE0_TEST_TIMEOUT: '2', RT_GATE0_FAKE_SKEW_S: '600' } });
  const r = s.run();
  assert.equal(r.gate, 'pass');
  assert.equal(existsSync(join(s.root, 'tmp')), true);
  assert.deepEqual(readdirSync(join(s.root, 'tmp')).filter((n) => n.startsWith('rt-gate0-')), []);
});
