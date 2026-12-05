import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCommitTrailers } from '../runtime/lib/commit-trailers.mjs';

const TRAILERS = { issue: 730, harness: 'pi', model: 'tokenarmy/claude-haiku-5-5' };
const MAC_HOME = ['', 'Users', 'placeholder', 'models', 'm1'].join('/');
const LINUX_HOME = ['', 'home', 'placeholder', 'm1'].join('/');
const TILDE_HOME = ['~', 'models', 'm1'].join('/');

test('appends the three trailers exactly, after one blank line', () => {
  assert.equal(applyCommitTrailers('feat: add trailers', TRAILERS),
    'feat: add trailers\n\nRoundtable-Issue: #730\nRoundtable-Harness: pi\nRoundtable-Model: tokenarmy/claude-haiku-5-5\n');
});

test('keeps the body and separates it from trailers by exactly one blank line', () => {
  assert.equal(applyCommitTrailers('subject\n\nbody line\n\n\n', TRAILERS),
    'subject\n\nbody line\n\nRoundtable-Issue: #730\nRoundtable-Harness: pi\nRoundtable-Model: tokenarmy/claude-haiku-5-5\n');
});

test('applying twice yields the same message as applying once', () => {
  const once = applyCommitTrailers('subject\n\nbody', TRAILERS);
  assert.equal(applyCommitTrailers(once, TRAILERS), once);
});

test('an existing trailer with a different value is replaced, not duplicated', () => {
  const stale = 'subject\n\nRoundtable-Issue: #1\nRoundtable-Harness: codex\nRoundtable-Model: old-model\n';
  const out = applyCommitTrailers(stale, TRAILERS);
  assert.equal(out, applyCommitTrailers('subject', TRAILERS));
  assert.equal(out.match(/^Roundtable-Issue:/gm).length, 1);
  assert.equal(out.match(/^Roundtable-Model:/gm).length, 1);
});

test('rejects values with a home-directory path, a hostname, or an address', () => {
  const rejected = [
    { harness: 'pi', model: MAC_HOME },
    { harness: 'pi', model: LINUX_HOME },
    { harness: 'pi', model: 'runner.local' },
    { harness: 'pi', model: 'runner.example.com' },
    { harness: 'pi', model: '192.0.2.1' },
    { harness: 'pi', model: 'v192.0.2.1' },
    { harness: 'pi', model: TILDE_HOME },
    { harness: 'pi', model: '2001:db8::1' },
    { harness: 'pi', model: 'fe80::1' },
    { harness: 'C:\\Users\\placeholder', model: 'm1' },
  ];
  for (const values of rejected) {
    assert.throws(() => applyCommitTrailers('subject', { issue: 730, ...values }), TypeError);
  }
});

test('accepts ordinary harness and model ids', () => {
  for (const harness of ['pi', 'codex']) {
    for (const model of ['tokenarmy/claude-haiku-5-5', 'gpt-6.1-terra']) {
      assert.doesNotThrow(() => applyCommitTrailers('subject', { issue: 730, harness, model }));
    }
  }
});

test('rejects values that would break the trailer line and a non-positive issue', () => {
  assert.throws(() => applyCommitTrailers('subject', { ...TRAILERS, model: 'm1\nRoundtable-Issue: #2' }), TypeError);
  assert.throws(() => applyCommitTrailers('subject', { ...TRAILERS, issue: 0 }), TypeError);
});
