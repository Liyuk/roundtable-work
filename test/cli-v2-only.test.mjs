import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { main } from '../runtime/cli.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('runtime/cli.ts does not import ./lib/cli.mjs', () => {
  const cliSource = readFileSync(join(repoRoot, 'runtime/cli.ts'), 'utf8');
  assert.doesNotMatch(cliSource, /import\s*\(\s*['"]\.\/lib\/cli\.mjs['"]\s*\)/);
  assert.doesNotMatch(cliSource, /from\s+['"]\.\/lib\/cli\.mjs['"]/);
});

test('unknown command prints unknown-command message and USAGE to stderr and returns 2', async () => {
  const out = [];
  const err = [];
  const code = await main(['not-a-v2-command'], {
    stdout: { write: (text) => { out.push(text); return true; } },
    stderr: { write: (text) => { err.push(text); return true; } },
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), '');
  const stderrText = err.join('');
  assert.match(stderrText, /^solosteward: unknown command: not-a-v2-command\n/);
  assert.match(stderrText, /usage: solosteward <command>/);
});

test('missing command prints USAGE to stderr and returns 2', async () => {
  const out = [];
  const err = [];
  const code = await main([], {
    stdout: { write: (text) => { out.push(text); return true; } },
    stderr: { write: (text) => { err.push(text); return true; } },
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), '');
  const stderrText = err.join('');
  assert.doesNotMatch(stderrText, /unknown command:/);
  assert.match(stderrText, /^usage: solosteward <command>/);
});
