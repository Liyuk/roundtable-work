// Gate 0 CI parity (#721): site build/validate checks and a portability lint over added shell and .mjs lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const PARITY = join(hostDir, 'bin', 'rt-gate0-parity');
const GATE0 = join(hostDir, 'bin', 'rt-gate0');
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A git worktree whose HEAD commit holds `files` (path -> text), so proc_guarded can read HEAD.
function repo(dir, files) {
  const wt = join(dir, 'wt');
  mkdirSync(wt);
  const git = (...args) => spawnSync('git', ['-C', wt, ...GIT, ...args], { encoding: 'utf8' });
  git('init', '-q');
  for (const [path, lines] of Object.entries(files)) {
    mkdirSync(dirname(join(wt, path)), { recursive: true });
    writeFileSync(join(wt, path), Array.isArray(lines) ? lines.join('\n') + '\n' : lines);
  }
  git('add', '-A');
  git('commit', '-qm', 'base');
  return wt;
}

// Unified -U0 diff in which every line of `files` (path -> lines[]; text is split) is added.
function diffOf(files) {
  return Object.entries(files).map(([p, v]) => { const lines = Array.isArray(v) ? v : v.replace(/\n$/, '').split('\n'); return [
    `diff --git a/${p} b/${p}`, `--- /dev/null`, `+++ b/${p}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => '+' + l),
  ].join('\n'); }).join('\n') + '\n';
}

function run(t, { files = {}, diff = diffOf(files), args = [], env = {} }) {
  const dir = sandbox(t);
  const wt = repo(dir, files);
  const diffFile = join(dir, 'd.diff');
  writeFileSync(diffFile, diff);
  const r = spawnSync(PARITY, ['--wt', wt, '--diff-file', diffFile, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: r.status, stderr: r.stderr, lines: r.stdout.split('\n').filter(Boolean) };
}

// Lint helper: lines of one file, all added, site checks off.
function lint(t, path, lines) {
  return run(t, { files: { [path]: lines }, args: ['--no-site'] }).lines;
}
const lintFiles = (t, files) => run(t, { files, args: ['--no-site'] }).lines;

// "path:line [rule]" for each row with the given status, e.g. FAIL.
const keys = (lines, status = 'FAIL') => lines
  .filter((l) => l.startsWith(status + '\tportability\t'))
  .map((l) => l.split('\t')[2].split(' ').slice(0, 2).join(' '));
const passed = (lines) => lines.some((l) => /^PASS\tportability\t\d+ added lines scanned$/.test(l));

test('date -d and --date fail; date -u +%s passes (date-d)', (t) => {
  const out = lint(t, 'host/bin/a.sh', ['d=$(date -d "1 day" +%s)', 'date -u +%s', 'date --date=@0']);
  assert.deepEqual(keys(out), ['host/bin/a.sh:1 [date-d]', 'host/bin/a.sh:3 [date-d]']);
});

test('sed -i variants: plain, empty suffix, and combined short flag fail; -i.bak passes (sed-inplace)', (t) => {
  const out = lint(t, 'host/bin/a.sh', [
    `sed -i 's/a/b/' f`, `sed -i '' 's/a/b/' f`, `sed -i.bak 's/a/b/' f`, `sed -Ei 's/a/b/' f`, `sed -i''  's/a/b/' f`,
  ]);
  assert.deepEqual(keys(out), ['host/bin/a.sh:1 [sed-inplace]', 'host/bin/a.sh:2 [sed-inplace]', 'host/bin/a.sh:4 [sed-inplace]']);
});

test('sed -nr warns, sed -E does not (sed-r)', (t) => {
  const out = lint(t, 'host/bin/a.sh', [`sed -nr 's/a/b/p' f`, `sed -E 's/a/b/' f`]);
  assert.deepEqual(keys(out, 'INFO'), ['host/bin/a.sh:1 [sed-r]']);
  assert.deepEqual(keys(out), []);
});

test('stat -c and -f fail; plain stat and fs.statSync in .mjs pass (stat-fmt)', (t) => {
  const sh = lint(t, 'host/bin/a.sh', ['stat -c %s f', 'stat -f %z f', 'stat f']);
  assert.deepEqual(keys(sh), ['host/bin/a.sh:1 [stat-fmt]', 'host/bin/a.sh:2 [stat-fmt]']);
  const mjs = lintFiles(t, { 'scripts/x.mjs': ["const s = fs.statSync('f');", "execSync('stat -c %s f');"] });
  assert.deepEqual(keys(mjs), ['scripts/x.mjs:2 [stat-fmt]']);
});

test('grep -P and grep -oP fail; grep -E and rg -P pass (grep-P)', (t) => {
  const out = lint(t, 'host/bin/a.sh', ['grep -P "x" f', 'grep -oP "x" f', 'grep -E "x" f', 'rg -P "x" f']);
  assert.deepEqual(keys(out), ['host/bin/a.sh:1 [grep-P]', 'host/bin/a.sh:2 [grep-P]']);
});

test('find -printf fails; find -name passes (find-printf)', (t) => {
  const out = lint(t, 'host/bin/a.sh', ['find . -printf "%p"', 'find . -name x']);
  assert.deepEqual(keys(out), ['host/bin/a.sh:1 [find-printf]']);
});

test('mktemp -t without XXX and --tmpdir fail; templates and -d pass (mktemp-gnu)', (t) => {
  const out = lint(t, 'host/bin/a.sh', ['t=$(mktemp -t foo)', 't=$(mktemp -t foo.XXXXXX)', 'mktemp --tmpdir=x', 'mktemp -d']);
  assert.deepEqual(keys(out), ['host/bin/a.sh:1 [mktemp-gnu]', 'host/bin/a.sh:3 [mktemp-gnu]']);
});

test('/proc/ fails unless guarded within 5 lines above; process.platform guard in .mjs passes (proc-read)', (t) => {
  assert.deepEqual(keys(lint(t, 'host/bin/a.sh', ['echo a', 'cat /proc/cpuinfo'])), ['host/bin/a.sh:2 [proc-read]']);
  const guarded = ['[ -e /proc ] || exit 0', 'a', 'b', 'c', 'cat /proc/x'];
  assert.deepEqual(keys(lint(t, 'host/bin/a.sh', guarded)), []);
  const far = ['[ -e /proc ] || exit 0', 'a', 'b', 'c', 'd', 'e', 'cat /proc/x'];
  assert.deepEqual(keys(lint(t, 'host/bin/a.sh', far)), ['host/bin/a.sh:7 [proc-read]']);
  const mjs = lintFiles(t, { 'scripts/x.mjs': ["if (process.platform === 'linux') {", "  readFileSync('/proc/self/stat');"], 'scripts/y.mjs': ["readFileSync('/proc/self/stat');"] });
  assert.deepEqual(keys(mjs), ['scripts/y.mjs:1 [proc-read]']);
});

test('warn-only rules report INFO, never FAIL (readlink-f, xargs-r, sort-V, base64-w)', (t) => {
  const out = lint(t, 'host/bin/a.sh', ['readlink -f x', 'xargs -r rm', 'sort -V f', 'base64 -w0 f', 'readlink x']);
  assert.deepEqual(keys(out), []);
  assert.deepEqual(keys(out, 'INFO'), ['host/bin/a.sh:1 [readlink-f]', 'host/bin/a.sh:2 [xargs-r]', 'host/bin/a.sh:3 [sort-V]', 'host/bin/a.sh:4 [base64-w]']);
  assert.ok(passed(out));
});

test('rt-portable-ok waiver (case-sensitive) and commented lines never fire', (t) => {
  const out = lint(t, 'host/bin/a.sh', [
    'date -d x # rt-portable-ok: guarded above', '# date -d x', '  # sed -i s/a/b/ f', '', 'date -d x # RT-PORTABLE-OK',
  ]);
  assert.deepEqual(keys(out), ['host/bin/a.sh:5 [date-d]']);
  assert.deepEqual(keys(lintFiles(t, { 'scripts/x.mjs': ['// stat -c %s f'] })), []);
});

test('out-of-scope paths and removed lines never fire; in-scope positive control does (scope)', (t) => {
  const diff = [
    'diff --git a/docs/x.md b/docs/x.md', '--- /dev/null', '+++ b/docs/x.md', '@@ -0,0 +1 @@', '+date -d x',
    'diff --git a/host/test/x.test.mjs b/host/test/x.test.mjs', '--- /dev/null', '+++ b/host/test/x.test.mjs', '@@ -0,0 +1 @@', '+stat -c %s f',
    'diff --git a/host/bin/rt-gate0-parity b/host/bin/rt-gate0-parity', '--- /dev/null', '+++ b/host/bin/rt-gate0-parity', '@@ -0,0 +1 @@', '+date -d x',
    'diff --git a/scripts/sub/x.mjs b/scripts/sub/x.mjs', '--- /dev/null', '+++ b/scripts/sub/x.mjs', '@@ -0,0 +1 @@', '+stat -c %s f',
    'diff --git a/host/bin/a.sh b/host/bin/a.sh', '--- a/host/bin/a.sh', '+++ b/host/bin/a.sh', '@@ -1 +1 @@', '-date -d x', '+date -u +%s',
    'diff --git a/scripts/x.mjs b/scripts/x.mjs', '--- /dev/null', '+++ b/scripts/x.mjs', '@@ -0,0 +1 @@', '+stat -c %s f',
    '',
  ].join('\n');
  const out = run(t, { diff, args: ['--no-site'] }).lines;
  assert.deepEqual(keys(out), ['scripts/x.mjs:1 [stat-fmt]']);
});

test('site: missing scripts are skipped; failing build:site reports FAIL with tail; passing both gives PASS x2', (t) => {
  const pkg = (scripts) => JSON.stringify({ scripts });
  const none = run(t, { files: { 'package.json': pkg({ test: 'x' }) }, args: ['--no-lint'] }).lines;
  assert.deepEqual(none, [
    'INFO\tsite-build\tskipped (no npm script)',
    'INFO\tsite-validate\tskipped (no npm script)',
  ]);
  // npm appends `--check` to build:site; the trailing `#` comments it out of the node command.
  const bad = run(t, {
    files: { 'package.json': pkg({ 'build:site': `node -e "console.log('bad one');process.exit(3)" #`, 'validate:site': 'node -e 0' }) },
    args: ['--no-lint'],
  }).lines;
  assert.equal(bad[0].split('\t').slice(0, 2).join('\t'), 'FAIL\tsite-build');
  assert.match(bad[0], /npm run build:site exit 3: .*bad one/);
  assert.equal(bad[1], 'PASS\tsite-validate\tnpm run validate:site exit 0');
  const slow = run(t, {
    files: { 'package.json': pkg({ 'build:site': `node -e "setTimeout(()=>{},5000)" #`, 'validate:site': 'node -e 0' }) },
    args: ['--no-lint'], env: { RT_GATE0_SITE_TIMEOUT: '1' },
  }).lines;
  assert.match(slow[0], /^FAIL\tsite-build\tnpm run build:site timeout after 1s$/);
});

test('output is byte-identical across two runs and sorted by path, line, rule', (t) => {
  const files = { 'host/bin/b.sh': ['sed -i x f', 'date -d x'], 'host/bin/a.sh': ['stat -c %s f', 'readlink -f x'] };
  const a = run(t, { files, args: ['--no-site'] });
  const dir = sandbox(t);
  const wt = repo(dir, files);
  const diffFile = join(dir, 'd.diff');
  writeFileSync(diffFile, diffOf(files));
  const again = spawnSync(PARITY, ['--wt', wt, '--diff-file', diffFile, '--no-site'], { encoding: 'utf8' });
  assert.equal(again.stdout, a.lines.join('\n') + '\n');
  assert.deepEqual(keys(a.lines), ['host/bin/a.sh:1 [stat-fmt]', 'host/bin/b.sh:1 [sed-inplace]', 'host/bin/b.sh:2 [date-d]']);
});

test('rt-gate0 with RT_GATE0_PARITY=0 has no site or portability lines; default run reports them (hook)', (t) => {
  const dir = sandbox(t);
  const pkg = JSON.stringify({ scripts: { test: 'node -e 0', 'build:site': 'node -e 0 #', 'validate:site': 'node -e 0' } });
  const wt = join(dir, 'wt');
  mkdirSync(join(wt, 'host', 'bin'), { recursive: true });
  const git = (...args) => spawnSync('git', ['-C', wt, ...GIT, ...args], { encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(wt, 'package.json'), pkg);
  git('add', '-A'); git('commit', '-qm', 'base');
  writeFileSync(join(wt, 'host', 'bin', 'x.sh'), 'date -d now\n');
  git('add', '-A'); git('commit', '-qm', 'head');
  const env = { ...process.env, RT_GH_REAL: join(dir, 'no-gh'), RT_GATE0_EXTRA_HOSTS: '', RT_ISSUE_TITLE: '' };
  const off = spawnSync(GATE0, [wt, 'HEAD~1', '721'], { encoding: 'utf8', env: { ...env, RT_GATE0_PARITY: '0' } });
  assert.doesNotMatch(off.stdout, /site-|portability/);
  const { RT_GATE0_PARITY, ...onEnv } = env;
  const on = spawnSync(GATE0, [wt, 'HEAD~1', '721'], { encoding: 'utf8', env: onEnv });
  assert.match(on.stdout, /\[PASS\] site-build/);
  assert.match(on.stdout, /\[FAIL\] portability/);
  assert.match(on.stdout, /host\/bin\/x\.sh:1 \[date-d\]/);
  assert.match(on.stdout, /\[PASS\] site-validate/);
  assert.doesNotMatch(on.stdout, /\[FAIL\] site/);
});

test('internal error (exit 2) of the parity tool shows as [info], never [FAIL] (hook)', (t) => {
  const dir = sandbox(t);
  const wt = repo(dir, { 'package.json': JSON.stringify({ scripts: { test: 'node -e 0' } }) });
  const r = spawnSync(GATE0, [wt, 'HEAD', '721'], { encoding: 'utf8', env: { ...process.env, RT_GATE0_PARITY: '1', RT_GATE0_SITE_TIMEOUT: 'soon', RT_GH_REAL: join(dir, 'no-gh') } });
  assert.match(r.stdout, /\[info\] parity: error exit 2/);
  assert.doesNotMatch(r.stdout, /\[FAIL\] (site|portability)/);
});
