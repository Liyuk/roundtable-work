import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diffHasSecret } from '../../runtime/redact.ts';

test('diffHasSecret ignores deleted lines and context lines containing secrets', () => {
  const diff = [
    'diff --git a/auth.ts b/auth.ts',
    'index 1111111..2222222 100644',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1,4 +1,2 @@',
    ' const keep = "Bearer existing";',
    '-const header = "Bearer old_secret_value";',
    '-const query = "token=old_token_value";',
    '+const header = "";',
  ].join('\n');

  assert.equal(diffHasSecret(diff), false);
});

test('diffHasSecret ignores +++ diff headers', () => {
  const diff = [
    'diff --git a/token=header.ts b/token=header.ts',
    '--- a/token=header.ts',
    '+++ b/token=header.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');

  assert.equal(diffHasSecret(diff), false);
});

test('diffHasSecret detects newly added secrets on + lines', () => {
  const bearerDiff = [
    'diff --git a/auth.ts b/auth.ts',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1 +1 @@',
    '-const header = "";',
    '+const header = "Bearer new_secret_value";',
  ].join('\n');
  assert.equal(diffHasSecret(bearerDiff), true);

  const tokenDiff = [
    'diff --git a/auth.ts b/auth.ts',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1 +1 @@',
    '-const q = "";',
    '+const q = "token=new_token_value";',
  ].join('\n');
  assert.equal(diffHasSecret(tokenDiff), true);

  const plusPlusDiff = [
    'diff --git a/auth.ts b/auth.ts',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1 +1 @@',
    '+++token=new_token_value',
  ].join('\n');
  assert.equal(diffHasSecret(plusPlusDiff), true);
});
