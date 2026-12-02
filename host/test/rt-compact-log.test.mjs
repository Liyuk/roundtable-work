// rt-compact-log: deterministic, bounded digest of gate/test logs (stdin -> stdout). Fixtures are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'rt-compact-log');
const run = (input, args = [], env = {}) =>
  spawnSync('python3', [script, ...args], { input, encoding: 'utf8', env: { ...process.env, ...env } });
const digest = (input, root, extra = []) => run(input, ['--root', root, ...extra]).stdout;

function workdir(t) {
  const base = mkdtempSync(join(tmpdir(), 'rt-compact-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return join(base, 'wt');
}

// Node test-runner style output: two inline failures, a summary, and the "failing tests:" repeat.
const nodeLog = ({ ms = '3.2', suffix = 'a1b2c3d4', root = '/x/wt' } = {}) => [
  '[FAIL] tests: npm test exit 1',
  'FAILED_CHECKS: tests',
  `\x1b[31m✖ adds numbers (${ms}ms)\x1b[39m`,
  '  AssertionError [ERR_ASSERTION]: expected 3 got 4',
  `      at TestContext.<anonymous> (${root}/host/test/a.test.mjs:5:3)`,
  '      at node:internal/test_runner/test:900:5',
  '      at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
  '      at Module.load (node_modules/foo/index.js:1:1)',
  `      at more (/tmp/rt-gate0-${suffix}/x/host/b.mjs:1:1)`,
  '      at deeper (/tmp/rt-gate0-a1b2c3d4/x/host/c.mjs:1:1)',
  'ℹ tests 2',
  'ℹ fail 1',
  '✖ failing tests:',
  '',
  `test at ${root}/host/test/a.test.mjs:3:1`,
  `✖ adds numbers (${ms}ms)`,
  '  AssertionError [ERR_ASSERTION]: expected 3 got 4',
].join('\n');

test('strips ANSI and CR progress lines', (t) => {
  const out = run('\x1b[32mok\x1b[0m line\r10%\r100%\r\nplain\x1b[2K\n', ['--root', workdir(t)]);
  assert.equal(out.status, 0);
  assert.equal(out.stdout, '100%\nplain\n');
});

test('dedupes inline + "failing tests:" repeat into one block', (t) => {
  const out = digest(nodeLog(), workdir(t));
  assert.equal(out.split('✖ adds numbers').length - 1, 1);
  assert.ok(!out.includes('failing tests:'));
  assert.ok(!out.includes('(×'));
});

test('drops node:internal and node_modules frames; keeps K frames with "+N frames" marker', (t) => {
  const out = digest(nodeLog(), workdir(t), ['--max-frames', '2']);
  assert.ok(!out.includes('node:internal'));
  assert.ok(!out.includes('node_modules/'));
  assert.ok(out.includes('    … +1 frames\n'));
  assert.equal(out.split('\n').filter((l) => /^\s+at /.test(l)).length, 2);
});

test('durations <10s removed, >=10s rendered as (Ns)', (t) => {
  const out = digest('✖ fast (3.2ms)\n✖ slow (174000ms)\n', workdir(t));
  assert.equal(out, '✖ fast\n✖ slow (174s)\n');
});

test('temp paths masked; root and home paths relativized', (t) => {
  const root = workdir(t);
  const input = [
    'file:///tmp/rt-gate0-a1b2c3d4/x/host/a.mjs failed',
    `${root}/host/b.mjs:1:1 failed`,
    `${homedir()}/.cache/c.mjs failed`,
  ].join('\n');
  assert.equal(digest(input, root), '$TMP/rt-gate0-*/x/host/a.mjs failed\n./host/b.mjs:1:1 failed\n~/.cache/c.mjs failed\n');
});

test('determinism: variant inputs differing in sub-10s durations, temp suffixes and root give identical output', (t) => {
  const rootA = workdir(t);
  const rootB = workdir(t);
  const a = digest(nodeLog({ ms: '3.2', suffix: 'a1b2c3d4', root: rootA }), rootA);
  const b = digest(nodeLog({ ms: '7.9', suffix: 'zz99ab12', root: rootB }), rootB);
  assert.ok(a.length > 0);
  assert.equal(a, b);
});

test('idempotence: compact(compact(x)) == compact(x), including with an omitted marker', (t) => {
  const root = workdir(t);
  const big = Array.from({ length: 30 }, (_, i) => `✖ test ${i}\n  Error: ${'m'.repeat(120)} ${i}\n    at f (${root}/a.mjs:1:1)`).join('\n');
  for (const [input, args] of [[nodeLog(), []], [big, ['--max-chars', '1000']]]) {
    const once = digest(input, root, args);
    assert.equal(digest(once, root, args), once);
  }
});

test('max-chars respected; first failure always present; omitted marker counts dropped failures', (t) => {
  const root = workdir(t);
  const input = Array.from({ length: 30 }, (_, i) => `✖ test ${i}\n  Error: ${'m'.repeat(120)} ${i}`).join('\n');
  const out = digest(input, root, ['--max-chars', '1000']);
  assert.ok(out.length <= 1000);
  assert.ok(out.includes('✖ test 0\n'));
  const kept = out.split('\n').filter((l) => /^✖ test \d+$/.test(l)).length;
  assert.match(out, new RegExp(`omitted ${30 - kept} failure block\\(s\\)`));
  const tiny = digest(input, root, ['--max-chars', '50']);
  assert.ok(tiny.includes('✖ test 0\n'));
});

test('headers ([FAIL], FAILED_CHECKS, GATE0) come first, then failures, summary, other', (t) => {
  const input = 'ℹ tests 1\n✖ a\n  boom\n[FAIL] tests: npm test exit 1\nFAILED_CHECKS: tests\nrandom text\n';
  assert.equal(digest(input, workdir(t)), '[FAIL] tests: npm test exit 1\nFAILED_CHECKS: tests\n✖ a\n  boom\nℹ tests 1\nrandom text\n');
});

test('non-node text passes through with consecutive-duplicate collapse', (t) => {
  assert.equal(digest('warn x\nwarn x\nwarn x\nother\n', workdir(t)), 'warn x (×3)\nother\n');
});

test('empty input gives empty output; invalid UTF-8 is replaced, CRLF handled', (t) => {
  const root = workdir(t);
  assert.equal(digest('', root), '');
  assert.equal(digest(Buffer.from([0x66, 0x6f, 0x6f, 0xff, 0xfe, 0x0d, 0x0a, 0x62, 0x61, 0x72, 0x0a]), root), 'foo\uFFFD\uFFFD\nbar\n');
});

test('fail-open with RT_COMPACT_LOG_TEST_RAISE=1 gives passthrough marker and exit 0', () => {
  const out = run('abc\n', [], { RT_COMPACT_LOG_TEST_RAISE: '1' });
  assert.equal(out.status, 0);
  assert.equal(out.stdout, 'abc\n\n[rt-compact-log: passthrough]\n');
});

test('bad args exit 2', () => {
  assert.equal(run('', ['--max-chars', 'x']).status, 2);
  assert.equal(run('', ['--bogus']).status, 2);
});
