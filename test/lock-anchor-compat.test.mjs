import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { anchorRootOf, readProjectId } from '../runtime/lib/lock.mjs';

test('a legacy repo without project.json keeps the anchor at the state base', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'rt-anchor-compat-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const repo = join(base, 'legacy');
  await mkdir(join(repo, '.roundtable', 'state'), { recursive: true });

  // Pre-change value for this environment: <XDG_STATE_HOME>/roundtable, with no project id segment.
  const xdgEnv = { XDG_STATE_HOME: join(base, 'xdg') };
  const projectId = await readProjectId(repo);
  assert.equal(projectId, undefined);
  assert.equal(anchorRootOf({ env: xdgEnv, home, projectId }), resolve(base, 'xdg', 'roundtable'));
  assert.equal(anchorRootOf({ env: {}, home, projectId }), resolve(home, '.local', 'state', 'roundtable'));
  assert.equal(anchorRootOf({ env: { RTW_STATE_DIR: join(base, 's') }, home, projectId }), resolve(base, 's'));

  // With an in-repo pin the anchor moves to <base>/projects/<id> (unchanged rule).
  await writeFile(join(repo, '.roundtable', 'project.json'), JSON.stringify({ projectId: 'alpha' }));
  assert.equal(anchorRootOf({ env: xdgEnv, home, projectId: await readProjectId(repo) }), resolve(base, 'xdg', 'roundtable', 'projects', 'alpha'));
});
