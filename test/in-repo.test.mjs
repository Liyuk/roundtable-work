import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'rtw-inrepo-env-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));
// Private HOME, XDG and RTW dirs for every child, so no run touches the real user directories.
const env = {
  ...process.env,
  HOME: join(sandbox, 'home'),
  XDG_CONFIG_HOME: join(sandbox, 'config'),
  XDG_STATE_HOME: join(sandbox, 'state'),
  RTW_CONFIG_DIR: join(sandbox, 'rtw-config'),
  RTW_STATE_DIR: join(sandbox, 'rtw-state'),
};
const fixtureRepo = (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rtw-inrepo-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  return repo;
};
// Every regular file in the repo except .git, as repo-relative paths.
const repoFiles = (repo, dir = '') => readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((entry) => {
  const rel = join(dir, entry.name);
  if (rel === '.git') return [];
  return entry.isDirectory() ? repoFiles(repo, rel) : [rel];
});

test('install --in-repo writes exactly .roundtable/project.json in the repo', (t) => {
  const repo = fixtureRepo(t);
  const result = spawnSync(process.execPath, [installer, '--target', repo, '--in-repo', '--skill-root', join(sandbox, 'skill-root')], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(repoFiles(repo), [join('.roundtable', 'project.json')]);
  assert.match(JSON.parse(readFileSync(join(repo, '.roundtable/project.json'), 'utf8')).projectId, /^[a-z0-9][a-z0-9-]{0,63}$/);
});
