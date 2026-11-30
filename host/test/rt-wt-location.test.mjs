// A4: rt-wt creates worktrees in the sibling rt-wt/<n>, never under RT_HOME; a legacy RT_HOME/wt/<n> is moved out and
// left as a symlink. Real git against a local bare origin (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RT_WT = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'rt-wt');
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rt-wt-loc-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...a) => spawnSync('git', a, { cwd, env: ENV, encoding: 'utf8' });
  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  mkdirSync(join(seed, 'scripts'));
  writeFileSync(join(seed, 'scripts', 'install.mjs'), '');
  git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'seed');
  git(root, 'clone', '-q', '--bare', seed, join(root, 'origin.git'));
  git(root, 'clone', '-q', join(root, 'origin.git'), join(root, 'roundtable-work'));
  const rt = join(root, 'rt-loop');
  mkdirSync(rt);
  const repo = join(root, 'roundtable-work');
  const env = { ...ENV, RT_HOME: rt, RT_REPO_DIR: repo };
  return { root, rt, repo, env, git: (...a) => git(repo, ...a) };
}

const underRT = (p, rt) => p === rt || p.startsWith(rt + '/');

test('A4: rt-wt creates the worktree under the sibling rt-wt/<n>, not under RT_HOME/wt', (t) => {
  const s = setup(t);
  const r = spawnSync(RT_WT, ['5'], { env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const p = realpathSync(r.stdout.trim());
  assert.equal(p, join(s.root, 'rt-wt', '5'));
  assert.ok(!underRT(p, s.rt), 'worktree path is not under RT_HOME');
  const listed = s.git('worktree', 'list', '--porcelain').stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
  assert.ok(listed.includes(p), 'git knows the sibling worktree');
  assert.ok(listed.every((w) => !underRT(realpathSync(w), realpathSync(s.rt))), 'no worktree of the repo is under RT_HOME');
});

test('A4: a legacy worktree at RT_HOME/wt/<n> is moved out to rt-wt/<n>, with a symlink left for existing callers', (t) => {
  const s = setup(t);
  mkdirSync(join(s.rt, 'wt'));
  assert.equal(s.git('worktree', 'add', '-q', join(s.rt, 'wt', '6'), '-b', 'rt/6-pi', 'origin/main').status, 0);
  const r = spawnSync(RT_WT, ['6'], { env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const p = realpathSync(r.stdout.trim());
  assert.equal(p, join(s.root, 'rt-wt', '6'));
  assert.ok(existsSync(join(p, 'scripts', 'install.mjs')), 'the moved worktree has its files');
  assert.ok(lstatSync(join(s.rt, 'wt', '6')).isSymbolicLink(), 'RT_HOME/wt/6 is a link to the worktree');
  assert.equal(realpathSync(join(s.rt, 'wt', '6')), p);
});

test('F4: a plain directory at RT_HOME/wt/<n> that cannot be moved fails loudly, it is not reused as the role cwd', (t) => {
  const s = setup(t);
  mkdirSync(join(s.rt, 'wt', '7'), { recursive: true });
  const r = spawnSync(RT_WT, ['7'], { env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot move .* by hand/);
  assert.equal(r.stdout, '');
  assert.ok(!existsSync(join(s.root, 'rt-wt', '7')), 'no worktree was created');
});
