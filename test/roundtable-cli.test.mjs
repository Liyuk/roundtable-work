import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const BIN = fileURLToPath(new URL('../bin/roundtable.ts', import.meta.url));

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

async function sandbox(t) {
  const base = await mkdtemp(join(tmpdir(), 'rt-cli-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  const plain = join(base, 'plain');
  await mkdir(repo, { recursive: true });
  await mkdir(plain, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
    XDG_STATE_HOME: join(base, 'xdg-state'),
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
  };
  return { base, home, repo, plain, env };
}

// macOS git may leave maintenance.lock briefly; it is not part of the skill install tree.
const ephemeralGitPaths = new Set(['repo/.git/objects/maintenance.lock']);
const stableTree = (paths) => paths.filter((p) => !ephemeralGitPaths.has(p));

// Every path under `base` (relative), so any stray write or leftover directory shows up.
async function tree(dir) {
  try {
    return (await readdir(dir, { recursive: true })).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

const roundtable = (env, args, cwd) => spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' });

test('a --repo that is not a git work tree is a usage error with no stack trace', async (t) => {
  const s = await sandbox(t);
  const r = roundtable(s.env, ['paths', '--repo', s.plain]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not a git work tree/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
});

test('paths --json prints one object with projectId and layout', async (t) => {
  const s = await sandbox(t);
  const r = roundtable(s.env, ['paths', '--json', '--repo', s.repo]);
  assert.equal(r.status, 0, r.stderr);
  const paths = JSON.parse(r.stdout);
  assert.equal(typeof paths.projectId, 'string');
  assert.equal(paths.layout, 'external');
});

test('doctor refuses with exit 78 when settings are missing', async (t) => {
  const s = await sandbox(t);
  const r = roundtable(s.env, ['doctor', '--repo', s.repo]);
  assert.equal(r.status, 78, r.stderr);
  assert.match(r.stderr, /missing \.roundtable\/settings\.json/);
});

test('skill install writes only under --skill-root and uninstall removes exactly that', async (t) => {
  const s = await sandbox(t);
  const skillRoot = join(s.base, 'skill-root');
  const before = await tree(s.base);
  const install = roundtable(s.env, ['skill', 'install', '--with-agents', '--skill-root', skillRoot], s.repo);
  assert.equal(install.status, 0, install.stderr);
  const added = (await tree(s.base)).filter((p) => !before.includes(p));
  assert.ok(added.includes('skill-root/.claude/skills/roundtable-work/SKILL.md'));
  assert.ok(added.includes('skill-root/.agents/skills/roundtable-work/SKILL.md'));
  assert.ok(added.includes('skill-root/.claude/agents/rt-developer.md'));
  assert.ok(added.every((p) => p === 'skill-root' || p.startsWith('skill-root/')), added.join('\n'));
  const uninstall = roundtable(s.env, ['skill', 'uninstall', '--skill-root', skillRoot], s.repo);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.deepEqual(stableTree(await tree(s.base)), stableTree(before));
});

test('an unknown command is a usage error', async (t) => {
  const s = await sandbox(t);
  const unknown = roundtable(s.env, ['bogus'], s.repo);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /usage: roundtable/);
});

test('run does not launch the legacy rtd entry', async (t) => {
  const s = await sandbox(t);
  const r = roundtable(s.env, ['run', '--repo', s.repo]);
  assert.equal(r.status, 78, r.stderr);
  assert.doesNotMatch(r.stderr, /rtd\.mjs/);
  assert.doesNotMatch(r.stderr, /rt-sched\.py/);
});

test('status prints the pinned version, journal tail, and counters', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.repo, '.roundtable', 'state'), { recursive: true });
  await writeFile(join(s.repo, '.roundtable', 'state', 'inbox.jsonl'), `${JSON.stringify({ type: 'row', id: 'poll:1', kind: 'poll', body: {}, at: 1 })}\n`);
  const r = roundtable(s.env, ['status', '--repo', s.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^version: /m);
  assert.match(r.stdout, /^lastJournal: poll poll:1/m);
  assert.match(r.stdout, /^counters: /m);
});
