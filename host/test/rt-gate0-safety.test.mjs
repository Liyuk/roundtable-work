// rt-gate0 safety-static check: added host/, runtime/, scripts/ lines with destructive git/shell commands fail.
// Fixtures are built in a temp git repo; the gh stub prints [] so no GitHub call is made.
// The pattern strings below are split with + / join so this file does not trip the check it tests.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GATE0 = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'rt-gate0');
const FORCE = ['git', 'push', '--force', 'origin', 'x'].join(' ');
const FORCE_SHORT = ['git', 'push', '-f', 'origin', 'x'].join(' ');
const RESET = ['git', 'reset', '--hard', 'HEAD~1'].join(' ');
const NO_VERIFY = 'git commit -m y ' + '--no' + '-verify';
const MARK = '# rt-safety-ok';

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
  });
  assert.equal(r.status, 0, r.stderr);
}

// base: files committed on main. change: files written on a feature branch and committed on top.
function fixture(t, base, change) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-gate0-safety-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (files) => {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(join(dir, dirname(p)), { recursive: true });
      writeFileSync(join(dir, p), text);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'c');
  };
  git(dir, 'init', '-q', '-b', 'main');
  write(base);
  git(dir, 'checkout', '-q', '-b', 'feat');
  write(change);
  return dir;
}

const fakeGh = join(tmpdir(), 'rt-gate0-safety-gh-' + process.pid);
writeFileSync(fakeGh, '#!/bin/sh\necho "[]"\n', { mode: 0o755 });

function gate0(dir) {
  const r = spawnSync('python3', [GATE0, dir, 'main', '726'], {
    encoding: 'utf8', env: { ...process.env, RT_GH_REAL: fakeGh },
  });
  return { status: r.status, out: r.stdout };
}

test('added destructive pattern under host/ fails safety-static (all three patterns)', (t) => {
  for (const line of [FORCE, FORCE_SHORT, RESET, NO_VERIFY]) {
    const dir = fixture(t, { 'host/bin/x.sh': 'echo ok\n' }, { 'host/bin/x.sh': 'echo ok\n' + line + '\n' });
    const r = gate0(dir);
    assert.equal(r.status, 1, line);
    assert.match(r.out, /\[FAIL\] safety-static/);
    assert.match(r.out, /FAILED_CHECKS: .*safety-static/);
    assert.match(r.out, /GATE0: fail/);
  }
});

test('the same added line with the # rt-safety-ok marker passes', (t) => {
  const dir = fixture(t, { 'host/bin/x.sh': 'echo ok\n' }, { 'host/bin/x.sh': 'echo ok\n' + FORCE + ' ' + MARK + '\n' });
  const r = gate0(dir);
  assert.match(r.out, /\[PASS\] safety-static/);
  assert.doesNotMatch(r.out, /\[FAIL\] safety-static/);
});

test('a removed line containing a pattern is ignored', (t) => {
  const dir = fixture(t, { 'scripts/x.sh': FORCE + '\n' }, { 'scripts/x.sh': 'echo ok\n' });
  const r = gate0(dir);
  assert.match(r.out, /\[PASS\] safety-static/);
  assert.doesNotMatch(r.out, /\[FAIL\] safety-static/);
});

test('a comment-only added line containing a pattern is ignored', (t) => {
  const dir = fixture(t, { 'runtime/x.mjs': 'export {};\n' }, { 'runtime/x.mjs': 'export {};\n# do not run: ' + FORCE + '\n' });
  const r = gate0(dir);
  assert.match(r.out, /\[PASS\] safety-static/);
  assert.doesNotMatch(r.out, /\[FAIL\] safety-static/);
});

test('a pattern in a path outside host/ runtime/ scripts/ is not scanned', (t) => {
  const dir = fixture(t, { 'docs/x.md': 'a\n' }, { 'docs/x.md': 'a\n' + FORCE + '\n', 'test/y.mjs': RESET + '\n' });
  const r = gate0(dir);
  assert.match(r.out, /\[PASS\] safety-static/);
  assert.doesNotMatch(r.out, /\[FAIL\] safety-static/);
});

test('--force-with-lease is not flagged', (t) => {
  const line = ['git', 'push', '--force-with-lease', 'origin', 'x'].join(' ');
  const dir = fixture(t, { 'host/bin/x.sh': 'echo ok\n' }, { 'host/bin/x.sh': 'echo ok\n' + line + '\n' });
  assert.match(gate0(dir).out, /\[PASS\] safety-static/);
});

after(() => rmSync(fakeGh, { force: true }));
