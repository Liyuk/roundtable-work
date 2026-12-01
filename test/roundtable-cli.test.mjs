import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_REPO_DIR } from '../runtime/lib/project-paths.mjs';

const BIN = fileURLToPath(new URL('../bin/roundtable', import.meta.url));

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

test('doctor prints the layer, config, harness and state lines and writes nothing', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.base, 'cfg'), { recursive: true });
  await writeFile(join(s.base, 'cfg', 'limits.json'), JSON.stringify({ maxConcurrentWorkers: 2 }));
  await mkdir(join(s.repo, IN_REPO_DIR), { recursive: true });
  await writeFile(join(s.repo, IN_REPO_DIR, 'limits.json'), JSON.stringify({ maxSessionMinutes: 99 }));
  const before = await tree(s.base);
  const r = roundtable(s.env, ['doctor', '--repo', s.repo]);
  assert.ok([0, 1].includes(r.status), r.stderr);
  assert.match(r.stdout, /^LAYOUT external project=\S+ source=derived$/m);
  assert.match(r.stdout, /^LAYERS defaults < global < project < overlay$/m);
  assert.match(r.stdout, /^LAYER global present /m);
  assert.match(r.stdout, /^LAYER project present /m);
  assert.match(r.stdout, /^LAYER overlay absent /m);
  assert.match(r.stdout, /^CONFIG maxConcurrentWorkers=2 \(global\)$/m);
  assert.match(r.stdout, /^REJECTED maxSessionMinutes \(project\): looser than lower layer$/m);
  assert.match(r.stdout, /^HARNESS table=shipped /m);
  assert.match(r.stdout, /^STATE /m);
  assert.doesNotMatch(r.stdout, /\b99\b/);
  assert.deepEqual(await tree(s.base), before);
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
  assert.deepEqual(await tree(s.base), before);
});

test('init and migrate are not available yet; an unknown command is a usage error', async (t) => {
  const s = await sandbox(t);
  const init = roundtable(s.env, ['init', '--repo', s.repo]);
  assert.equal(init.status, 2);
  assert.match(init.stderr, /roundtable init is not available yet \(#606\)/);
  const migrate = roundtable(s.env, ['migrate', '--repo', s.repo]);
  assert.equal(migrate.status, 2);
  assert.match(migrate.stderr, /roundtable migrate is not available yet/);
  const unknown = roundtable(s.env, ['bogus'], s.repo);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /usage: roundtable/);
});

test('run launches the rtd entry and exits with its code', async (t) => {
  const s = await sandbox(t);
  // No --handler or --routing: runtime/rtd.mjs refuses with its own usage exit 2, which run must pass through.
  const r = roundtable(s.env, ['run', '--repo', s.repo]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: rtd\.mjs --work-root/);
});
