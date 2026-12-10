import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireLock } from '../runtime/lib/lock.mjs';
import { IN_REPO_DIR, resolveProjectPaths } from '../runtime/lib/project-paths.mjs';

const LEGACY_CLI = fileURLToPath(new URL('../runtime/lib/cli.mjs', import.meta.url));
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

async function sandbox(t) {
  const base = await mkdtemp(join(tmpdir(), 'rt-migrate-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  await mkdir(repo, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const env = {
    PATH: process.env.PATH,
    HOME: join(base, 'home'),
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
    XDG_STATE_HOME: join(base, 'xdg-state'),
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
  };
  return { base, repo, env, inRepo: join(repo, IN_REPO_DIR) };
}

// Every path under `dir` (relative), so any stray write, move or deletion shows up.
async function tree(dir) {
  try {
    return (await readdir(dir, { recursive: true })).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

const migrate = (env, repo) => spawnSync(process.execPath, [LEGACY_CLI, 'migrate', '--repo', repo], { env, encoding: 'utf8' });

async function legacyFixture(s) {
  const { inRepo } = s;
  await mkdir(join(inRepo, 'state'), { recursive: true });
  await writeFile(join(inRepo, 'state', 'queue.json'), '{"items":[]}\n');
  await writeFile(join(inRepo, 'state', 'heartbeat.json'), JSON.stringify({ schemaVersion: 1, writtenAt: Date.now() - 600_000 }));
  await mkdir(join(inRepo, 'tickets'), { recursive: true });
  await writeFile(join(inRepo, 'tickets', 'T-1.md'), '# ticket\n');
  await mkdir(join(inRepo, 'memory'), { recursive: true });
  await writeFile(join(inRepo, 'memory', 'notes.md'), 'note\n');
  await writeFile(join(inRepo, 'harness-candidates.json'), '[]\n');
  await writeFile(join(inRepo, 'team.md'), 'team\n');
  await writeFile(join(inRepo, 'policy.md'), 'policy\n');
  await writeFile(join(inRepo, 'project.json'), JSON.stringify({ projectId: 'legacy-fixture' }));
  await writeFile(join(inRepo, 'limits.json'), JSON.stringify({ maxConcurrentWorkers: 2 }));
  await writeFile(join(inRepo, 'install.json'), '{}\n');
  await mkdir(join(s.repo, '.claude'), { recursive: true });
  await mkdir(join(s.repo, '.agents'), { recursive: true });
}

test('a legacy in-repo layout migrates to the external layout and keeps leftovers', async (t) => {
  const s = await sandbox(t);
  await legacyFixture(s);
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: s.env.HOME });
  assert.equal(paths.layout, 'legacy-in-repo');
  const ext = join(s.env.RTW_STATE_DIR, 'projects', paths.projectId);

  const r = migrate(s.env, s.repo);
  assert.equal(r.status, 0, r.stderr);

  assert.equal(await readFile(join(ext, 'state', 'queue.json'), 'utf8'), '{"items":[]}\n');
  assert.equal(await readFile(join(ext, 'tickets', 'T-1.md'), 'utf8'), '# ticket\n');
  assert.equal(await readFile(join(ext, 'memory', 'notes.md'), 'utf8'), 'note\n');
  assert.equal(await readFile(join(ext, 'harness-candidates.json'), 'utf8'), '[]\n');
  assert.ok(existsSync(join(ext, 'logs')));
  assert.equal(await readFile(join(s.env.RTW_CONFIG_DIR, 'projects', paths.projectId, 'team.md'), 'utf8'), 'team\n');
  assert.equal(await readFile(join(s.env.RTW_CONFIG_DIR, 'projects', paths.projectId, 'policy.md'), 'utf8'), 'policy\n');
  assert.deepEqual(JSON.parse(await readFile(join(s.env.RTW_CONFIG_DIR, 'projects', paths.projectId, 'project.json'), 'utf8')),
    { version: 1, projectId: paths.projectId, inRepo: false });

  assert.equal(existsSync(join(s.inRepo, 'state')), false);
  assert.ok(existsSync(join(s.inRepo, 'state.migrated', 'queue.json')));
  assert.ok(existsSync(join(s.inRepo, 'team.md')));
  assert.ok(existsSync(join(s.inRepo, 'project.json')));
  assert.ok(existsSync(join(s.inRepo, 'limits.json')));
  assert.match(r.stdout, /^\.roundtable\/install\.json$/m);
  assert.match(r.stdout, /^\.roundtable\/state\.migrated$/m);
  assert.match(r.stdout, /^\.claude$/m);
  assert.match(r.stdout, /^\.agents$/m);
  assert.equal((await resolveProjectPaths({ workspace: s.repo, env: s.env, home: s.env.HOME })).layout, 'external');
});

test('a second migrate on an external repo says nothing to migrate and exits 0', async (t) => {
  const s = await sandbox(t);
  await legacyFixture(s);
  assert.equal(migrate(s.env, s.repo).status, 0);
  const before = await tree(s.base);
  const again = migrate(s.env, s.repo);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^nothing to migrate$/m);
  assert.deepEqual(await tree(s.base), before);
});

test('migrate refuses with a fresh heartbeat and moves nothing', async (t) => {
  const s = await sandbox(t);
  await legacyFixture(s);
  await writeFile(join(s.inRepo, 'state', 'heartbeat.json'), JSON.stringify({ schemaVersion: 1, writtenAt: Date.now() }));
  const before = await tree(s.base);
  const r = migrate(s.env, s.repo);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /heartbeat is fresh/);
  assert.deepEqual(await tree(s.base), before);
});

test('migrate refuses while the rtd lock is held and moves nothing', async (t) => {
  const s = await sandbox(t);
  await legacyFixture(s);
  const handle = await acquireLock({
    lockPath: join(s.inRepo, 'state', 'rtd.lock.d'), repoRoot: s.inRepo, anchorRoot: s.env.RTW_STATE_DIR, env: s.env,
  });
  t.after(() => handle.release());
  const before = await tree(s.base);
  const r = migrate(s.env, s.repo);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /lock is held/);
  assert.deepEqual(await tree(s.base), before);
});

test('migrate refuses when the destination state is not empty and moves nothing', async (t) => {
  const s = await sandbox(t);
  await legacyFixture(s);
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: s.env.HOME });
  const destState = join(s.env.RTW_STATE_DIR, 'projects', paths.projectId, 'state');
  await mkdir(destState, { recursive: true });
  await writeFile(join(destState, 'other.json'), '{}\n');
  const before = await tree(s.base);
  const r = migrate(s.env, s.repo);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /destination state is not empty/);
  assert.deepEqual(await tree(s.base), before);
});

test('migrate refuses when any destination is occupied and moves nothing', async (t) => {
  const s = await sandbox(t);
  await legacyFixture(s);
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: s.env.HOME });
  const destTickets = join(s.env.RTW_STATE_DIR, 'projects', paths.projectId, 'tickets');
  await mkdir(destTickets, { recursive: true });
  await writeFile(join(destTickets, 'other.md'), 'other\n');
  const before = await tree(s.base);
  const r = migrate(s.env, s.repo);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /destination tickets is not empty/);
  assert.equal(existsSync(join(s.inRepo, 'state')), true);
  assert.equal(existsSync(join(s.inRepo, 'state.migrated')), false);
  assert.equal(existsSync(join(s.env.RTW_CONFIG_DIR, 'projects', paths.projectId, 'project.json')), false);
  assert.deepEqual(await tree(s.base), before);
});
