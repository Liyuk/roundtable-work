import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { daemonStatePaths, runLoop } from '../runtime/lib/daemon-loop.mjs';
import { openInbox } from '../runtime/lib/event-inbox.mjs';
import { openInterventions } from '../runtime/lib/interventions.mjs';
import { openOutbox } from '../runtime/lib/outbox.mjs';
import { openTimers } from '../runtime/lib/event-timers.mjs';
import { resolveProjectPaths } from '../runtime/lib/project-paths.mjs';

const RTD = fileURLToPath(new URL('../runtime/rtd.mjs', import.meta.url));

async function sandbox(t) {
  const base = await mkdtemp(join(realpathSync(tmpdir()), 'rt-state-path-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  const env = { PATH: process.env.PATH, HOME: join(base, 'home'), XDG_CONFIG_HOME: join(base, 'xdg-config'), RTW_CONFIG_DIR: join(base, 'cfg'), RTW_STATE_DIR: join(base, 'state') };
  return { base, repo, env, home: join(base, 'home') };
}

test('external layout: the daemon work root is the anchor, its state dir and heartbeat are the resolver paths', async (t) => {
  const s = await sandbox(t);
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: s.home });
  assert.equal(paths.layout, 'external');
  const daemon = daemonStatePaths(paths.anchorRoot);
  assert.equal(daemon.stateDir, paths.stateDir);
  assert.equal(daemon.heartbeatFile, paths.heartbeatFile);
  // One real cycle against the external work root writes its heartbeat where the resolver says.
  const ac = new AbortController();
  await runLoop({ pass: async () => ac.abort(), pollMs: 1000, cycleDeadlineMs: 5000, workRoot: paths.anchorRoot, stateDir: daemon.stateDir, baseWorkers: 1, signal: ac.signal, sample: () => ({ load1: 0, cpus: 1, memAvailableRatio: 1 }), sleep: () => new Promise(() => {}) });
  assert.equal(JSON.parse(await readFile(paths.heartbeatFile, 'utf8')).daemon.state, 'stopped');
});

test('external layout: inbox, outbox, interventions and timers write under <anchor>/state, never <anchor>/.roundtable/state', async (t) => {
  const s = await sandbox(t);
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: s.home });
  const { anchorRoot: anchor, stateDir } = paths;
  openInbox(anchor, { stateDir }).accept({ source_event_id: 'e1', kind: 'heartbeat', issue: null, payload: {}, receivedAt: 1 });
  openOutbox(anchor, { stateDir }).enqueue({ id: 'n1', kind: 'notification', issue: null, payload: { subtype: 'digest' } });
  openInterventions(anchor, { stateDir }).append({ category: 'resource', ref: 'none', reason: 'x', internalized: 'no', source: 'self', at: new Date(0).toISOString() }, { key: 'k1' });
  openTimers(anchor, { stateDir }).once({ id: 't1', at: new Date(0).toISOString(), event: { kind: 'heartbeat', issue: null, payload: {} } });
  for (const file of ['event-inbox.jsonl', 'outbox.jsonl', 'interventions.jsonl', 'timers.json']) {
    assert.ok(existsSync(join(stateDir, file)), `${file} under <anchor>/state`);
  }
  assert.equal(existsSync(join(anchor, '.roundtable')), false, 'no <anchor>/.roundtable directory');
});

test('legacy-in-repo layout: inbox, outbox, interventions and timers keep <repo>/.roundtable/state', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.repo, '.roundtable', 'state'), { recursive: true });
  openInbox(s.repo).accept({ source_event_id: 'e1', kind: 'heartbeat', issue: null, payload: {}, receivedAt: 1 });
  openOutbox(s.repo).enqueue({ id: 'n1', kind: 'notification', issue: null, payload: { subtype: 'digest' } });
  openInterventions(s.repo).append({ category: 'resource', ref: 'none', reason: 'x', internalized: 'no', source: 'self', at: new Date(0).toISOString() }, { key: 'k1' });
  openTimers(s.repo).once({ id: 't1', at: new Date(0).toISOString(), event: { kind: 'heartbeat', issue: null, payload: {} } });
  for (const file of ['event-inbox.jsonl', 'outbox.jsonl', 'interventions.jsonl', 'timers.json']) {
    assert.ok(existsSync(join(s.repo, '.roundtable', 'state', file)), `${file} under <repo>/.roundtable/state`);
  }
});

test('external layout: an overlay requiredVersionRange that does not match makes rtd exit 3 before any work starts', async (t) => {
  const s = await sandbox(t);
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: s.home });
  await mkdir(paths.projectConfigDir, { recursive: true });
  await writeFile(join(paths.projectConfigDir, 'limits.json'), JSON.stringify({ requiredVersionRange: '>=99.0.0' }));
  const r = spawnSync(process.execPath, [RTD, '--work-root', paths.anchorRoot, '--anchor', '--repo-root', s.repo, '--queue', 'q.json', '--handler', 'h.mjs', '--routing', 'r.json', '--loop'], { encoding: 'utf8', env: s.env });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /does not satisfy requiredVersionRange >=99\.0\.0/);
  assert.equal(existsSync(paths.stateDir), false, 'nothing is written under the anchor');
});

test('legacy-in-repo layout: the daemon state dir stays <repo>/.roundtable/state', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.repo, '.roundtable', 'state'), { recursive: true });
  const paths = await resolveProjectPaths({ workspace: s.repo, env: s.env, home: s.home });
  assert.equal(paths.layout, 'legacy-in-repo');
  const daemon = daemonStatePaths(paths.inRepoDir);
  assert.equal(daemon.stateDir, join(s.repo, '.roundtable', 'state'));
  assert.equal(daemon.heartbeatFile, join(s.repo, '.roundtable', 'state', 'heartbeat.json'));
  assert.equal(daemon.heartbeatFile, paths.heartbeatFile);
});

test('rtd --anchor accepts only an absolute work root', () => {
  const r = spawnSync(process.execPath, [RTD, '--work-root', 'relative/anchor', '--anchor', '--queue', 'q.json', '--handler', 'h.mjs', '--routing', 'r.json', '--loop'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--anchor requires an absolute --work-root path/);
});
