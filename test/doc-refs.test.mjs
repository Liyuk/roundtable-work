import test from 'node:test';
import assert from 'node:assert/strict';
import { findDeadRefs } from '../scripts/check-doc-refs.mjs';

test('reports a dead backticked repo path with its line number', () => {
  const md = [
    '# Title',
    '',
    'See `runtime/missing.mjs` for details.',
  ].join('\n');

  const dead = findDeadRefs(md, () => false);
  assert.deepEqual(dead, [{ line: 3, path: 'runtime/missing.mjs' }]);
});

test('reports a dead markdown link target and strips fragment', () => {
  const md = 'Read [guide](docs/gone.md#section) first.';
  const dead = findDeadRefs(md, () => false);
  assert.deepEqual(dead, [{ line: 1, path: 'docs/gone.md' }]);
});

test('passes for a live path, a glob, placeholders, and a fenced code block', () => {
  const live = new Set(['runtime/cli.ts', 'test/runtime/']);
  const md = [
    'Live file `runtime/cli.ts` and dir `test/runtime/`.',
    'Glob `runtime/*.mjs` and placeholders `runtime/<name>.mjs`, `docs/{id}.md`, `scripts/$TOOL.sh`, `bin/>out.log`.',
    '',
    '```sh',
    'node scripts/does-not-exist.mjs',
    '`runtime/also-dead.mjs`',
    '```',
    '',
    '~~~md',
    '[dead](docs/fenced-dead.md)',
    '~~~',
  ].join('\n');

  const dead = findDeadRefs(md, (p) => live.has(p));
  assert.deepEqual(dead, []);
});

test('checks all configured repo prefixes and ignores non-repo prefixes', () => {
  const md = [
    '`runtime/a.mjs`',
    '`bin/b.ts`',
    '`scripts/c.mjs`',
    '`test/d.mjs`',
    '`docs/e.md`',
    '`.agents/f.md`',
    '`deploy/g.service`',
    '`site/h.html`',
    '`.github/i.yml`',
    '`host/ignored.py`',
    '`other/ignored.mjs`',
  ].join('\n');

  const dead = findDeadRefs(md, () => false);
  assert.deepEqual(
    dead.map((d) => d.path),
    [
      'runtime/a.mjs',
      'bin/b.ts',
      'scripts/c.mjs',
      'test/d.mjs',
      'docs/e.md',
      '.agents/f.md',
      'deploy/g.service',
      'site/h.html',
      '.github/i.yml',
    ],
  );
});
