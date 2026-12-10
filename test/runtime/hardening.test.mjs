// Regression tests for the threat model of issue #49 (sections 2-6: rtd, state, classify, queue, paths).
// Test names start with the area, as listed in the threat table; the threat id is in the comment above each test.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import fsp, { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createStateStore, StaleEpochError } from '../../runtime/lib/state.mjs';
import { classify } from '../../runtime/lib/classify.mjs';
import { readQueue } from '../../runtime/lib/queue.mjs';
import { createConfinement } from '../../runtime/lib/paths.mjs';
import { lockDirectoryFor } from '../../runtime/lib/lock.mjs';


const tmp = () => mkdtemp(join(tmpdir(), 'rt-hard-'));
// Lock records live in the private anchor (RTW_STATE_DIR, inherited by spawned CLI processes), never in the
// work root. `.roundtable/state/rtd.lock.d` is only the caller-side path whose last component names the lock.
const ANCHOR = await mkdtemp(join(tmpdir(), 'rt-hard-anchor-'));
process.env.RTW_STATE_DIR = ANCHOR;
after(() => rm(ANCHOR, { recursive: true, force: true }));
const lockDirOf = (root) => lockDirectoryFor({ lockPath: join(root, '.roundtable', 'state', 'rtd.lock.d'), repoRoot: root, anchorRoot: ANCHOR });
const PASS = '审查结论：通过\nok';
const okHandler = async ({ phase }) => ({ exitCode: 0, output: phase === 'reviewing' ? PASS : 'ok' });
const stateFile = (root, id) => {
  const dir = join(root, 'state');
  let names = [];
  try { names = readdirSync(dir); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const prefix = `~${Buffer.from(id).toString('hex')}.epoch-`;
  const epochs = names.filter((n) => n.startsWith(prefix) && /^\d+\.json$/.test(n.slice(prefix.length))).map((n) => Number(n.slice(prefix.length, -5)));
  return join(dir, epochs.length ? `${prefix}${Math.max(...epochs)}.json` : `${id}.json`);
};
const seedState = async (root, id, text) => { await mkdir(join(root, 'state'), { recursive: true }); await writeFile(stateFile(root, id), typeof text === 'string' ? text : JSON.stringify(text)); };
// Children a test spawned are killed and awaited before its temp dir is removed, so a failed or timed-out test leaves none running.
const children = new Set();
const track = (child) => { children.add(child); child.once('exit', () => children.delete(child)); return child; };
const reap = () => Promise.all([...children].map((c) => new Promise((resolve) => { c.once('exit', resolve); c.kill('SIGKILL'); })));
const withRoot = (fn) => async () => { const root = await tmp(); try { await fn(root); } finally { await reap(); await rm(root, { recursive: true, force: true }); } };

// ---- R4: state writes are fenced by lock epoch ----
test('state: update(a) never writes another issue\'s file', withRoot(async (root) => {
  await seedState(root, 'a', { id: 'b', status: 'queued' });
  await seedState(root, 'b', 'SENTINEL');
  const store = await createStateStore({ workRoot: root });
  assert.equal((await store.load('a')).id, 'a');
  await store.update('a', (s) => { s.changedFiles = 1; });
  assert.equal(await readFile(stateFile(root, 'b'), 'utf8'), 'SENTINEL');
  assert.equal(JSON.parse(await readFile(stateFile(root, 'a'), 'utf8')).id, 'a');
}));

// ---- S3 / S4 ----
function spyFs(log, { names = [] } = {}) {
  let n = 0;
  return {
    ...fsPromises(),
    async open(path, flags, mode) {
      const fh = await fsp.open(path, flags, mode);
      const isDir = flags === 'r';
      return {
        writeFile: async (d) => { log.push('write'); return fh.writeFile(d); },
        sync: async () => { log.push(isDir ? 'fsync-dir' : 'fsync-file'); return fh.sync(); },
        close: () => fh.close(),
      };
    },
    async rename(a, b) { log.push('rename'); return fsp.rename(a, b); },
    next: () => names[n++] ?? `u${n}`,
  };
}
function fsPromises() { return { mkdir: fsp.mkdir, unlink: fsp.unlink, readFile: fsp.readFile }; }

test('state: save fsyncs temp file and directory before resolving', withRoot(async (root) => {
  const log = [];
  const store = await createStateStore({ workRoot: root, fs: spyFs(log) });
  await store.update('1', (s) => { s.changedFiles = 1; });
  assert.deepEqual(log, ['write', 'fsync-file', 'rename', 'fsync-dir']);
}));

test('state: save temp uses exclusive create', withRoot(async (root) => {
  const sentinel = join(root, 'outside.txt');
  await writeFile(sentinel, 'SENTINEL');
  await mkdir(join(root, 'state'));
  const spy = spyFs([], { names: ['fixed', 'fresh'] });
  await symlink(sentinel, join(root, 'state', `1.json.${process.pid}.fixed.tmp`));
  const store = await createStateStore({ workRoot: root, fs: spy, randomId: spy.next });
  await store.update('1', (s) => { s.changedFiles = 1; });
  assert.equal(await readFile(sentinel, 'utf8'), 'SENTINEL');
  assert.equal((await store.load('1')).changedFiles, 1);
}));

// ---- S5 / S6 ----
test('state: artifact records are append-only across attempts', withRoot(async (root) => {
  const store = await createStateStore({ workRoot: root });
  await store.recordArtifacts('1', { diff: 'out/a.diff', output: 'out/a.txt' });
  await store.retryDeveloper('1', 'developer_failure', 'x');
  await store.recordArtifacts('1', { diff: 'out/b.diff' });
  const s = await store.load('1');
  assert.equal(s.artifacts.diff, join(root, 'out/b.diff'));
  assert.deepEqual(s.artifactHistory.map((h) => [h.key, h.path, h.attempt]), [
    ['diff', join(root, 'out/a.diff'), 0], ['output', join(root, 'out/a.txt'), 0], ['diff', join(root, 'out/b.diff'), 1]]);
  await store.recordArtifacts('1', { diff: 'out/b.diff' }); // same path again: no duplicate entry
  assert.equal((await store.load('1')).artifactHistory.length, 3);
  const bytes = await readFile(stateFile(root, '1'), 'utf8');
  await assert.rejects(store.recordArtifacts('1', { diff: 'out/c.diff', patch: 'out/p' }), TypeError);
  assert.equal(await readFile(stateFile(root, '1'), 'utf8'), bytes, 'an unknown key is rejected, nothing is recorded');
}));

test('state: recorded artifact path is the confined absolute path', withRoot(async (root) => {
  const store = await createStateStore({ workRoot: root });
  await store.recordArtifacts('1', { worktree: 'wt/x' });
  assert.equal((await store.load('1')).artifacts.worktree, resolve(root, 'wt/x'));
}));

// ---- S7 / S8 ----
test('state: recover recomputes staleness inside update', withRoot(async (root) => {
  const clock = { t: 1_000_000 };
  const store = await createStateStore({ workRoot: root, now: () => clock.t, leaseTtlMs: 1000, heartbeatTimeoutMs: 5000 });
  await store.acquireLease('1', 'a');
  await store.beginPhase('1', 'developing');
  clock.t += 60_000; // lease and heartbeat are stale for any snapshot read now
  const [, rec] = await Promise.all([store.heartbeat('1', 'a'), store.recover('1')]);
  assert.equal(rec.action, 'held');
  assert.equal((await store.load('1')).lastEvent.type, 'phase_started', 'no recovered event');
}));

test('state: heartbeat with no lease is a no-op', withRoot(async (root) => {
  const store = await createStateStore({ workRoot: root });
  await store.heartbeat('1', 'a');
  await assert.rejects(readFile(stateFile(root, '1')), { code: 'ENOENT' });
  await store.beginPhase('1', 'developing');
  const bytes = await readFile(stateFile(root, '1'), 'utf8');
  await store.heartbeat('1', 'a');
  assert.equal(await readFile(stateFile(root, '1'), 'utf8'), bytes);
}));

// ---- classify ----
test('classify: exitCode null/undefined, or signal set -> failure class for every stage', () => {
  const expected = { developer: 'developer_failure', test: 'test_failure', reviewer: 'reviewer_unavailable', finalize: 'finalize_failure' };
  for (const [stage, cls] of Object.entries(expected)) {
    for (const e of [{}, { exitCode: null }, { exitCode: undefined, output: PASS }, { exitCode: '0', output: PASS }, { exitCode: NaN, output: PASS }, { exitCode: 0, signal: 'SIGKILL', output: PASS }, { exitCode: null, signal: 'SIGTERM', output: PASS }]) {
      assert.equal(classify({ stage, output: 'x', ...e }).class, cls, `${stage} ${JSON.stringify(e)}`);
    }
    assert.ok(['ok', 'review_passed'].includes(classify({ stage, exitCode: 0, output: PASS }).class), `${stage} exit 0 is success`);
  }
});

test('classify: any truthy timedOut is a timeout in every stage', () => {
  for (const stage of ['developer', 'test', 'reviewer', 'finalize']) {
    for (const timedOut of [true, 'yes', 1]) {
      const r = classify({ stage, exitCode: 0, output: PASS, timedOut });
      assert.equal(r.reason, 'timeout', `${stage} ${String(timedOut)}`);
      assert.ok(!['ok', 'review_passed'].includes(r.class));
    }
  }
});

test('classify: verdict must be the only token on the first line; 通过/打回/阻塞 map to passed/rejected/human_block', () => {
  const review = (output) => classify({ stage: 'reviewer', exitCode: 0, output });
  for (const bad of ['审查结论：通过 但是…', '审查结论：通过。', 'ok\n审查结论：通过', '审查结论：通过 打回', '审查结论：']) {
    assert.equal(review(bad).class, 'reviewer_unavailable', bad);
  }
  assert.equal(review('审查结论：通过').class, 'review_passed');
  assert.equal(review('审查结论：打回\nwhy').class, 'review_rejected');
  assert.equal(review('审查结论：阻塞').class, 'human_block');
});

test('classify: reviewer_unavailable.consumesDeveloperRetry === false', () => {
  for (const e of [{ exitCode: 1 }, { timedOut: true }, { exitCode: null, signal: 'SIGKILL' }, { exitCode: 0, output: 'nope' }]) {
    const r = classify({ stage: 'reviewer', ...e });
    assert.equal(r.class, 'reviewer_unavailable');
    assert.equal(r.consumesDeveloperRetry, false);
    assert.equal(r.preserveArtifacts, true);
  }
});

test('queue: ids differing only by case are treated as duplicates (first wins)', async () => {
  const { items } = await readQueue(['Abc', 'abc', { id: 'ABC' }, 'other']);
  assert.deepEqual(items.map((i) => i.id), ['Abc', 'other']);
});

test('queue: a malformed entry is skipped with reason "invalid" and the rest are returned', async () => {
  const { items, skipped } = await readQueue(['a', {}, { id: 'b', priority: 'high' }, { id: ['x'] }, { id: 'c', state: 5 }, 'd']);
  assert.deepEqual(items.map((i) => i.id), ['a', 'd']);
  assert.deepEqual(skipped.map((s) => [s.index, s.reason]), [[1, 'invalid'], [2, 'invalid'], [3, 'invalid'], [4, 'invalid']]);
});

test('queue: file larger than limit -> TypeError, no parse', withRoot(async (root) => {
  const confinement = await createConfinement(root);
  await writeFile(join(root, 'q.json'), JSON.stringify(Array.from({ length: 200 }, (_, i) => `id${i}`)));
  await assert.rejects(readQueue('q.json', { confinement, maxBytes: 100 }), TypeError);
  assert.equal((await readQueue('q.json', { confinement })).items.length, 200);
  await writeFile(join(root, 'huge.json'), `${'['.repeat(2 * 1024 * 1024)}`); // would be a SyntaxError if it were parsed
  await assert.rejects(readQueue('huge.json', { confinement }), (e) => e instanceof TypeError && !(e instanceof SyntaxError));
}));

test('state: a paused old epoch cannot replace a successor checkpoint or artifacts', withRoot(async (root) => {
  let resume, reached;
  const paused = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { resume = resolve; });
  const old = await createStateStore({ workRoot: root, fs: { ...fsp, async rename(a, b) { reached(); await gate; return fsp.rename(a, b); } } });
  old.setEpoch(1);
  const pending = old.update('race', (s) => { s.checkpoint = { phase: 'developing', at: 1 }; s.artifacts.output = 'old'; });
  await paused;
  const moduleUrl = new URL('../../runtime/lib/state.mjs', import.meta.url).href;
  const child = track(spawn(process.execPath, ['--input-type=module', '-e', `import { createStateStore } from ${JSON.stringify(moduleUrl)}; const s = await createStateStore({workRoot: process.argv[1]}); s.setEpoch(2); await s.update('race', x => { x.checkpoint = {phase:'testing', at:2}; x.artifacts.output = 'new'; });`, root], { stdio: 'inherit' }));
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0);
  resume();
  await pending;
  const state = await old.load('race');
  assert.equal(state.checkpoint.phase, 'testing');
  assert.equal(state.artifacts.output, 'new');
}));
