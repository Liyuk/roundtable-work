import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
const roundtable = fileURLToPath(new URL('../bin/roundtable.ts', import.meta.url));
const legacyCli = fileURLToPath(new URL('../runtime/lib/cli.mjs', import.meta.url));
const projectPaths = fileURLToPath(new URL('../runtime/lib/project-paths.mjs', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'rtw-zero-env-'));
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
  const repo = mkdtempSync(join(tmpdir(), 'rtw-zero-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  return repo;
};
const gitStatus = (repo) => execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
const ok = (result) => {
  assert.equal(result.status, 0, `${result.stderr}${result.stdout}`);
  return result;
};

test('install, paths, doctor, ensureProjectRoots and an ephemeral one-shot leave the repo clean', (t) => {
  const repo = fixtureRepo(t);
  const skillRoot = join(sandbox, 'skill-root');

  ok(spawnSync(process.execPath, [scripts('install.mjs'), '--target', repo, '--skill-root', skillRoot], { encoding: 'utf8', env }));
  assert.ok(existsSync(join(skillRoot, '.claude/skills/roundtable-work/SKILL.md')));
  assert.ok(existsSync(join(skillRoot, '.agents/skills/roundtable-work/SKILL.md')));

  const paths = JSON.parse(ok(spawnSync(process.execPath, [roundtable, 'paths', '--json', '--repo', repo], { encoding: 'utf8', env })).stdout);
  assert.equal(paths.layout, 'external');
  ok(spawnSync(process.execPath, [legacyCli, 'doctor', '--repo', repo], { encoding: 'utf8', env }));

  ok(spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { resolveProjectPaths, ensureProjectRoots } from ${JSON.stringify(projectPaths)};
    await ensureProjectRoots(await resolveProjectPaths({ workspace: ${JSON.stringify(repo)} }));`], { encoding: 'utf8', env }));
  assert.ok(existsSync(paths.stateDir), 'external state dir created');

  ok(spawnSync(process.execPath, [scripts('ephemeral.mjs'), '--target', repo, '--', process.execPath, '-e', ''], { encoding: 'utf8', env }));

  assert.equal(gitStatus(repo), '');
  for (const dir of ['.roundtable', '.claude', '.agents']) assert.equal(existsSync(join(repo, dir)), false, dir);
});

test('ephemeral one-shot keeps its project config and state under the temp dir', (t) => {
  const repo = fixtureRepo(t);
  const check = `const fs = require('node:fs'); const { RT_HOME, RTW_CONFIG_DIR, RTW_STATE_DIR } = process.env;
    if (![RTW_CONFIG_DIR, RTW_STATE_DIR].every((d) => d.startsWith(RT_HOME + '/'))) process.exit(3);
    if (!fs.readdirSync(RTW_STATE_DIR + '/projects').length) process.exit(4);`;
  ok(spawnSync(process.execPath, [scripts('ephemeral.mjs'), '--target', repo, '--', process.execPath, '-e', check], { encoding: 'utf8', env }));
  assert.equal(gitStatus(repo), '');
});
