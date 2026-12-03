import { existsSync } from 'node:fs';
import { appendFile, copyFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hostId, lockDirectoryFor, pidAlive } from './lock.mjs';
import { IN_REPO_DIR, resolveProjectPaths } from './project-paths.mjs';

const FRESH_MS = 120_000;
const MOVED = ['tickets', 'memory', 'harness-candidates.json'];
const COPIED = ['team.md', 'policy.md'];
const LEFTOVERS = [join(IN_REPO_DIR, 'install.json'), join(IN_REPO_DIR, 'state.migrated'), '.claude', '.agents'];

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

async function heartbeatFresh(paths, now) {
  const files = [
    join(paths.anchorRoot, 'state', 'heartbeat.json'),
    join(paths.anchorRoot, IN_REPO_DIR, 'state', 'heartbeat.json'),
    join(paths.inRepoDir, 'state', 'heartbeat.json'),
  ];
  for (const file of files) {
    const hb = await readJson(file);
    if (hb && now() - hb.writtenAt < FRESH_MS) return true;
  }
  return false;
}

/** An existing file, or a directory with entries, blocks a move or copy into that path. */
async function occupied(path) {
  if (!existsSync(path)) return false;
  return !(await stat(path)).isDirectory() || (await readdir(path)).length > 0;
}

/** The newest epoch of the anchored rtd lock is unreleased, unexpired, and not a dead local pid. */
async function lockHeld(paths, now) {
  const dir = lockDirectoryFor({ lockPath: join(paths.stateDir, 'rtd.lock.d'), repoRoot: paths.inRepoDir, anchorRoot: paths.anchorRoot });
  let names;
  try { names = await readdir(dir); } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const epochs = names.filter((n) => /^epoch-\d+$/.test(n)).map((n) => Number(n.slice('epoch-'.length)));
  if (epochs.length === 0) return false;
  const holder = await readJson(join(dir, `epoch-${Math.max(...epochs)}`));
  return Boolean(holder && !holder.released && holder.expiresAt > now() && !(holder.hostId === hostId() && !pidAlive(holder.pid)));
}

/**
 * Moves a legacy in-repo layout (`state`, `tickets`, `memory`, `harness-candidates.json`) to the external
 * state, copies team/policy to the project config dir, and writes `project.json` so the layout resolves as external.
 * Refusals are thrown before anything is touched. Nothing is deleted except the moved in-repo source files.
 * Returns `{ migrated, leftovers }`; `leftovers` are repo-relative paths the caller should mention.
 */
export async function migrateProject({ repoRoot, env = process.env, home = homedir(), now = Date.now }) {
  const paths = await resolveProjectPaths({ workspace: repoRoot, env, home });
  if (paths.layout !== 'legacy-in-repo') return { migrated: false, leftovers: [] };
  if (await heartbeatFresh(paths, now)) throw new Error('refusing: heartbeat is fresh (a daemon may be running)');
  if (await lockHeld(paths, now)) throw new Error('refusing: a lock is held at the anchor');

  const ext = join(paths.stateBase, 'projects', paths.projectId);
  const src = paths.inRepoDir;
  const destState = join(ext, 'state');
  const targets = {
    state: destState,
    logs: join(ext, 'logs'),
    ...Object.fromEntries(MOVED.filter((n) => existsSync(join(src, n))).map((n) => [n, join(ext, n)])),
    ...Object.fromEntries(COPIED.filter((n) => existsSync(join(src, n))).map((n) => [n, join(paths.projectConfigDir, n)])),
    'project.json': join(paths.projectConfigDir, 'project.json'),
  };
  for (const [name, target] of Object.entries(targets)) {
    if (await occupied(target)) throw new Error(`refusing: destination ${name} is not empty`);
  }

  await mkdir(join(ext, 'logs'), { recursive: true });
  const log = (line) => appendFile(join(ext, 'logs', 'migrate.log'), `${new Date(now()).toISOString()} ${line}\n`);
  await cp(join(src, 'state'), destState, { recursive: true, errorOnExist: true, force: false });
  await rename(join(src, 'state'), join(src, 'state.migrated'));
  await log('copied state; in-repo state renamed to state.migrated');
  for (const name of MOVED) {
    const from = join(src, name);
    if (!existsSync(from)) continue;
    await cp(from, join(ext, name), { recursive: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true, force: true });
    await log(`moved ${name}`);
  }
  await mkdir(paths.projectConfigDir, { recursive: true });
  for (const name of COPIED) {
    if (existsSync(join(src, name))) await copyFile(join(src, name), join(paths.projectConfigDir, name));
  }
  await writeFile(join(paths.projectConfigDir, 'project.json'), JSON.stringify({ version: 1, projectId: paths.projectId, inRepo: false }, null, 2));
  await log('wrote project.json');
  return { migrated: true, leftovers: LEFTOVERS.filter((p) => existsSync(join(paths.repoRoot, p))) };
}
