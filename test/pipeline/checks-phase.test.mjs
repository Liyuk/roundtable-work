import assert from 'node:assert/strict';
import test from 'node:test';

import { checksPhase, matchesRequiredCheck } from '../../runtime/lanes.ts';

test('matchesRequiredCheck accepts exact and matrix-suffixed names', () => {
  assert.equal(matchesRequiredCheck('check', 'check'), true);
  assert.equal(matchesRequiredCheck('check (ubuntu-latest)', 'check'), true);
  assert.equal(matchesRequiredCheck('check (macos-latest)', 'check'), true);
  assert.equal(matchesRequiredCheck('check-lint', 'check'), false);
  assert.equal(matchesRequiredCheck('checkout', 'check'), false);
  assert.equal(matchesRequiredCheck('check (ubuntu-latest)', 'check (ubuntu-latest)'), true);
});

test('checksPhase is green when every matrix variant of a required name succeeded', () => {
  assert.equal(checksPhase([
    { name: 'check (ubuntu-latest)', status: 'completed', conclusion: 'success' },
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'success' },
  ], ['check']), 'green');
});

test('checksPhase is red when any matrix variant failed', () => {
  assert.equal(checksPhase([
    { name: 'check (ubuntu-latest)', status: 'completed', conclusion: 'failure' },
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'success' },
  ], ['check']), 'red');
});

test('checksPhase stays pending when a matrix variant is still running or missing', () => {
  assert.equal(checksPhase([
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'success' },
    { name: 'check (ubuntu-latest)', status: 'in_progress', conclusion: null },
  ], ['check']), 'pending');
  assert.equal(checksPhase([
    { name: 'Validate and build', status: 'completed', conclusion: 'failure' },
  ], ['check']), 'pending');
});

test('checksPhase still matches a non-matrix required name exactly', () => {
  assert.equal(checksPhase([
    { name: 'ci', status: 'completed', conclusion: 'success' },
  ], ['ci']), 'green');
  assert.equal(checksPhase([
    { name: 'ci (extra)', status: 'completed', conclusion: 'success' },
  ], ['ci']), 'green');
  assert.equal(checksPhase([
    { name: 'ci-nightly', status: 'completed', conclusion: 'success' },
  ], ['ci']), 'pending');
});
