import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfigLayers } from '../runtime/lib/config-layers.mjs';
import { resolveProjectPaths } from '../runtime/lib/project-paths.mjs';

// Seam: loadConfigLayers({ name: 'limits', workspace, env, home }) with the real limits defaults and rules.
// Every test runs under temp dirs: HOME, XDG_*, RTW_* are all set explicitly and the real home is never read.
const setup = async (t, { git = true } = {}) => {
  const base = await mkdtemp(join(tmpdir(), 'rt-overlay-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
    XDG_STATE_HOME: join(base, 'xdg-state'),
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
  };
  const workspace = join(base, 'repo');
  await mkdir(workspace, { recursive: true });
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: workspace });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: workspace });
  }
  const writeJson = async (file, value) => {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, JSON.stringify(value));
  };
  const writeProject = (value) => writeJson(join(workspace, '.roundtable', 'limits.json'), value);
  const writeGlobal = (value, cfg = env.RTW_CONFIG_DIR) => writeJson(join(cfg, 'limits.json'), value);
  const writeOverlay = async (value, cfg = env.RTW_CONFIG_DIR) => {
    const { projectId } = await resolveProjectPaths({ workspace, env, home });
    await writeJson(join(cfg, 'projects', projectId, 'limits.json'), value);
  };
  return { base, home, env, workspace, writeProject, writeGlobal, writeOverlay };
};

const load = ({ workspace, env, home }) => loadConfigLayers({ name: 'limits', workspace, env, home });
const rejectedPairs = (r) => r.rejected.map(({ layer, key }) => [layer, key]);

test('overlay tightens the project layer: the stricter overlay value wins and is sourced to overlay', async (t) => {
  const s = await setup(t);
  await s.writeProject({ maxConcurrentWorkers: 4 });
  await s.writeOverlay({ maxConcurrentWorkers: 3 });
  const r = await load(s);
  assert.deepEqual([r.values.maxConcurrentWorkers, r.sources.maxConcurrentWorkers], [3, 'overlay']);
  assert.deepEqual(r.rejected, []);
});

test('a looser overlay value is rejected with layer and reason only; the value never appears in the output', async (t) => {
  const s = await setup(t);
  await s.writeProject({ maxConcurrentWorkers: 4 });
  await s.writeOverlay({ maxConcurrentWorkers: 9137 });
  const r = await load(s);
  assert.deepEqual([r.values.maxConcurrentWorkers, r.sources.maxConcurrentWorkers], [4, 'project']);
  assert.deepEqual(rejectedPairs(r), [['overlay', 'maxConcurrentWorkers']]);
  assert.equal(typeof r.rejected[0].reason, 'string');
  assert.doesNotMatch(JSON.stringify(r), /9137/);
});

test('an in-repo pin blocks an overlay pin: the lower layer keeps its value', async (t) => {
  const s = await setup(t);
  await s.writeProject({ requiredVersionRange: '>=0.2.0' });
  await s.writeOverlay({ requiredVersionRange: '>=0.9.0' });
  const r = await load(s);
  assert.deepEqual([r.values.requiredVersionRange, r.sources.requiredVersionRange], ['>=0.2.0', 'project']);
  assert.deepEqual(rejectedPairs(r), [['overlay', 'requiredVersionRange']]);
  assert.doesNotMatch(JSON.stringify(r.rejected), /0\.9\.0/);
});

test('an overlay pin sets a null pin when nothing below sets it', async (t) => {
  const s = await setup(t);
  await s.writeOverlay({ requiredVersionRange: '>=0.9.0' });
  const r = await load(s);
  assert.deepEqual([r.values.requiredVersionRange, r.sources.requiredVersionRange], ['>=0.9.0', 'overlay']);
});

test('XDG_CONFIG_HOME is honored for the global and overlay layers when RTW_CONFIG_DIR is unset', async (t) => {
  const s = await setup(t);
  const { RTW_CONFIG_DIR, ...env } = s.env;
  const xdgRtd = join(s.base, 'xdg-config', 'rtd');
  await s.writeGlobal({ maxWakeupsPerIssue: 2 }, xdgRtd);
  await s.writeOverlay({ maxAttemptsPerAssignment: 1 }, xdgRtd);
  const r = await load({ ...s, env });
  assert.deepEqual([r.values.maxWakeupsPerIssue, r.sources.maxWakeupsPerIssue], [2, 'global']);
  assert.deepEqual([r.values.maxAttemptsPerAssignment, r.sources.maxAttemptsPerAssignment], [1, 'overlay']);
});

test('layers lists defaults, global, project, overlay in order with path and presence', async (t) => {
  const s = await setup(t);
  await s.writeGlobal({ maxWakeupsPerIssue: 3 });
  await s.writeOverlay({ maxAttemptsPerAssignment: 1 });
  const r = await load(s);
  assert.deepEqual(r.layers.map(({ name, present }) => [name, present]), [
    ['defaults', true],
    ['global', true],
    ['project', false],
    ['overlay', true],
  ]);
  assert.equal(r.layers[1].path, join(s.env.RTW_CONFIG_DIR, 'limits.json'));
  assert.equal(r.layers[2].path, join(s.workspace, '.roundtable', 'limits.json'));
});

test('a non-git workspace keeps working with the old { name, workspace } shape; overlay is absent, not an error', async (t) => {
  const s = await setup(t, { git: false });
  await s.writeProject({ maxAttemptsPerAssignment: 1 });
  const r = await loadConfigLayers({ name: 'limits', workspace: s.workspace, globalPath: join(s.base, 'none.json') });
  assert.deepEqual([r.values.maxAttemptsPerAssignment, r.sources.maxAttemptsPerAssignment], [1, 'project']);
  assert.deepEqual(r.layers.at(-1), { name: 'overlay', path: null, present: false });
});
