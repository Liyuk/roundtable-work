import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

function parse(text) {
  const r = spawnSync('host/bin/rt-delegate', ['--parse-verdict'], { cwd: root, input: text, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const filler = (n) => Array.from({ length: n }, (_, i) => `note ${i + 1}`).join('\n');

test('Verdict: pass is pass', () => {
  assert.equal(parse('Verdict: pass\n'), 'pass');
});

test('Verdict: reject is fail', () => {
  assert.equal(parse('Verdict: reject\n'), 'fail');
});

test('Verdict: block is blocked', () => {
  assert.equal(parse('Verdict: block\n'), 'blocked');
});

test('Verdict: inconclusive is unavailable, never pass', () => {
  assert.equal(parse('Verdict: inconclusive\n'), 'unavailable');
});

test('text with no Verdict line is unavailable', () => {
  assert.equal(parse('Status: done\nall good\n'), 'unavailable');
});

test('INCONCLUSIVE on its own line is unavailable', () => {
  assert.equal(parse('INCONCLUSIVE\n'), 'unavailable');
});

test('legacy Chinese verdict line is pass', () => {
  assert.equal(parse('\u5ba1\u67e5\u7ed3\u8bba\uff1a\u901a\u8fc7\n'), 'pass');
});

test('Verdict: pass only after line 8 is unavailable', () => {
  assert.equal(parse(`${filler(8)}\nVerdict: pass\n`), 'unavailable');
});
