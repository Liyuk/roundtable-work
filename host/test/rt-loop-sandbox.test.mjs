// F3 (review r2): rt-loop.sh runs the chief only through bin/rt-sandbox, and rt-revert keeps its worktree outside RT_HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const modelCall = /\bpi -p\b|\bpi --|\bcodex exec\b/;

test('F3: every model invocation in rt-loop.sh and rt-revert runs under rt-sandbox', () => {
  for (const f of ['rt-loop.sh', join('bin', 'rt-revert')]) {
    const hits = readFileSync(join(hostDir, f), 'utf8').split('\n').filter((l) => modelCall.test(l) && !l.trimStart().startsWith('#'));
    for (const l of hits) assert.match(l, /rt-sandbox/, `${f}: model call outside rt-sandbox: ${l.trim()}`);
  }
});

test('F3: rt-revert WT path is outside RT_HOME and its parent is created before git worktree add', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rt-revert-wt-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = readFileSync(join(hostDir, 'bin', 'rt-revert'), 'utf8');
  const line = src.split('\n').find((l) => /^BR=.*WT=/.test(l));
  assert.ok(line, 'BR/WT assignment found');
  const rt = join(root, 'rt-loop');
  const r = spawnSync('bash', ['-c', `sha7=abc1234; RT_HOME="$1"; ${line}; printf %s "$WT"`, 'x', rt], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, join(root, 'rt-wt', 'revert-abc1234'));
  assert.ok(!r.stdout.startsWith(rt + '/'), 'worktree path is not under RT_HOME');
  assert.match(src, /mkdir -p "\$\(dirname "\$WT"\)"/);
});

test('F4: rt-loop.sh creates its worktree outside RT_HOME, with the parent created before git worktree add', () => {
  const src = readFileSync(join(hostDir, 'rt-loop.sh'), 'utf8');
  assert.match(src, /^\s*br="rt\/\$n-pi"; wt="\$\(dirname "\$RT_HOME"\)\/rt-wt\/\$n"$/m);
  assert.doesNotMatch(src, /wt="\$RT_HOME\/wt/);
  assert.match(src, /mkdir -p "\$\(dirname "\$wt"\)"\n\s*if git -C/);
});
