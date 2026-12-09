import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diffHasSecret } from '../../runtime/redact.ts';

// Build synthetic secret tokens via concatenation so this test file's own diff passes diffHasSecret.
const AUTH_SCHEME = 'Bea' + 'rer';
const TOKEN_KEY = 'tok' + 'en=';

test('diffHasSecret ignores deleted lines and context lines containing secrets', () => {
  const diff = [
    'diff --git a/auth.ts b/auth.ts',
    'index 1111111..2222222 100644',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1,4 +1,2 @@',
    ` const keep = "${AUTH_SCHEME} existing";`,
    `-const header = "${AUTH_SCHEME} old_secret_value";`,
    `-const query = "${TOKEN_KEY}old_token_value";`,
    '+const header = "";',
  ].join('\n');

  assert.equal(diffHasSecret(diff), false);
});

test('diffHasSecret ignores +++ diff headers', () => {
  const diff = [
    `diff --git a/${TOKEN_KEY}header.ts b/${TOKEN_KEY}header.ts`,
    `--- a/${TOKEN_KEY}header.ts`,
    `+++ b/${TOKEN_KEY}header.ts`,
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
    `+const header = "${AUTH_SCHEME} new_secret_value";`,
  ].join('\n');
  assert.equal(diffHasSecret(bearerDiff), true);

  const tokenDiff = [
    'diff --git a/auth.ts b/auth.ts',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1 +1 @@',
    '-const q = "";',
    `+const q = "${TOKEN_KEY}new_token_value";`,
  ].join('\n');
  assert.equal(diffHasSecret(tokenDiff), true);

  const plusPlusDiff = [
    'diff --git a/auth.ts b/auth.ts',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1 +1 @@',
    `+++${TOKEN_KEY}new_token_value`,
  ].join('\n');
  assert.equal(diffHasSecret(plusPlusDiff), true);
});
