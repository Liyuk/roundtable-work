import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createStateStore } from '../../runtime/lib/state.mjs';
import { acquireLock, hostId, lockDirectoryFor } from '../../runtime/lib/lock.mjs';
import { RECOVERY, recover } from '../../runtime/lib/recovery.mjs';
import { cycleSteps } from '../../runtime/lib/daemon-loop.mjs';
import { openInbox } from '../../runtime/lib/event-inbox.mjs';
import { openTimers } from '../../runtime/lib/event-timers.mjs';
import { openOutbox } from '../../runtime/lib/outbox.mjs';
import { detectStalls } from '../../runtime/lib/stall.mjs';

const tmp = () => mkdtemp(join(tmpdir(), 'rt-recovery-'));
const exists = (p) => access(p).then(() => true, () => false);
const PASS = '审查结论：通过\nok';
// Runtime lock records live in the private anchor (RTW_STATE_DIR, inherited by every child process), never in
// the work root: `.roundtable/state/rtd.lock.d` is only the caller-side path whose last component names the lock.
const ANCHOR = await mkdtemp(join(tmpdir(), 'rt-recovery-anchor-'));
process.env.RTW_STATE_DIR = ANCHOR;
process.on('exit', () => { try { rmSync(ANCHOR, { recursive: true, force: true }); } catch { /* leaving /tmp behind is harmless */ } });
const lockPathOf = (root) => join(root, '.roundtable', 'state', 'rtd.lock.d');
const lockDirOf = (root) => lockDirectoryFor({ lockPath: lockPathOf(root), repoRoot: root, anchorRoot: ANCHOR });
const epochsIn = (root) => readdirSync(lockDirOf(root)).map((n) => /^epoch-(\d+)$/.exec(n)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
const plantEpoch = (root, rec) => writeFileSync(join(lockDirOf(root), `epoch-${Math.max(0, ...epochsIn(root)) + 1}`), JSON.stringify(rec));
const topHolder = (root) => JSON.parse(readFileSync(join(lockDirOf(root), `epoch-${Math.max(...epochsIn(root))}`), 'utf8'));

// Fixture files standing in for a worktree, a diff and model output.
async function writeFixtures(root, id) {
  const files = { worktree: `worktrees/${id}/src.txt`, diff: `out/${id}.diff`, output: `out/${id}.txt` };
  await mkdir(join(root, 'worktrees', id), { recursive: true });
  await mkdir(join(root, 'out'), { recursive: true });
  await writeFile(join(root, files.worktree), 'work in progress');
  await writeFile(join(root, files.diff), '+ change');
  await writeFile(join(root, files.output), 'model output');
  return files;
}
// Recorded artifact paths are the confined absolute paths (threat S6).
const absFiles = (root, files) => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, join(root, v)]));
async function assertFixturesIntact(root, files) {
  assert.equal(await readFile(join(root, files.worktree), 'utf8'), 'work in progress');
  assert.equal(await readFile(join(root, files.diff), 'utf8'), '+ change');
  assert.equal(await readFile(join(root, files.output), 'utf8'), 'model output');
}

const HANDLER_SOURCE = `
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const root = process.env.RT_TEST_ROOT;
const mode = process.env.RT_TEST_MODE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = 'a'.repeat(40);
// The trusted handler module exports the read-only observation clients used by the real CLI path.
export const observationClients = {
  expectedSha: () => sha,
  issue: { async get() { return { state: 'open', labels: ['rt:running'] }; } },
  worktree: { async inspect() { return { dirty: false }; } },
  git: { async head() { return sha; }, async commit() { return { sha }; } },
  evidence: { async checks() { return { sha, conclusion: 'success' }; }, async review() { return { sha, conclusion: 'approved' }; } },
};
export default async function handler({ item, phase }) {
  if (mode === 'hold') {
    writeFileSync(join(root, 'started'), String(process.pid));
    const deadline = Date.now() + 15000;
    while (!existsSync(join(root, 'release')) && Date.now() < deadline) await sleep(20);
  }
  if (mode === 'crash') {
    if (phase === 'developing') {
      mkdirSync(join(root, 'out'), { recursive: true });
      writeFileSync(join(root, 'out', item.id + '.txt'), 'model output');
      return { exitCode: 0, output: 'ok', changedFiles: 2, artifacts: { output: 'out/' + item.id + '.txt' } };
    }
    if (phase === 'testing') process.exit(137);
  }
  return { exitCode: 0, output: phase === 'reviewing' ? '审查结论：通过\\nok' : 'ok' };
}
export async function preDispatch() { return { ok: true }; }
`;

const RECOVERY_CLASSES = ['host-freeze', 'scheduler-stall', 'quota', 'provider-timeout', 'invalid-output', 'gh-write-failed', 'ci-red', 'ci-cancelled', 'main-red-after-merge', 'merge-unknown', 'claim-stuck', 'revert-failed'];
const RECOVERY_NOW = Date.parse('2026-01-01T00:00:00Z');
const RECOVERY_T0 = RECOVERY_NOW;

test('single-flight: a live holder with an expired lock lease is stale; with a fresh lease it is not', async () => {
  const root = await tmp();
  try {
    const clock = { t: 10_000 };
    const lockPath = lockPathOf(root);
    const a = await acquireLock({ lockPath, repoRoot: root, owner: 'a', now: () => clock.t, ttlMs: 1000 });
    assert.equal(a.acquired, true);
    assert.equal((await acquireLock({ lockPath, repoRoot: root, owner: 'b', now: () => clock.t, ttlMs: 1000 })).acquired, false);
    clock.t += 1001;
    const b = await acquireLock({ lockPath, repoRoot: root, owner: 'b', now: () => clock.t, ttlMs: 1000 });
    assert.equal(b.acquired, true);
    assert.equal(await a.refresh(), false, 'the displaced owner can no longer refresh');
    assert.equal(await a.release(), true); // only rewrites a's own, superseded epoch file
    assert.equal(topHolder(root).token, b.token, "b's lock is untouched");
    assert.equal(topHolder(root).released, undefined);
    assert.equal(await b.release(), true);
    assert.equal(topHolder(root).released, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('recovery without any checkpoint restarts at developing and still keeps recorded artifacts', async () => {
  const root = await tmp();
  try {
    const files = await writeFixtures(root, '5');
    const clock = { t: 1000 };
    const store = await createStateStore({ workRoot: root, now: () => clock.t });
    await store.acquireLease('5', 'dead');
    await store.beginPhase('5', 'developing');
    await store.recordArtifacts('5', files);
    clock.t += 10 * 60_000;
    const rec = await store.recover('5');
    assert.equal(rec.action, 'resume');
    assert.equal(rec.resumePhase, 'developing');
    assert.equal(rec.state.lease, null);
    assert.deepEqual(rec.state.artifacts, absFiles(root, files));
    await assertFixturesIntact(root, files);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('RECOVERY has exactly the table classes, all frozen, each named in docs/architecture.md', async () => {
  assert.deepEqual(Object.keys(RECOVERY).sort(), [...RECOVERY_CLASSES].sort());
  assert.ok(Object.isFrozen(RECOVERY));
  for (const rule of Object.values(RECOVERY)) assert.ok(Object.isFrozen(rule));
  const doc = await readFile(new URL('../../docs/architecture.md', import.meta.url), 'utf8');
  for (const cls of RECOVERY_CLASSES) assert.ok(doc.includes(`\`${cls}\``), `${cls} is in the recovery table`);
});

test('recover: quota and provider-timeout wait on a timer, spend no budget; retryAfterMs overrides the default delay', () => {
  for (const cls of ['quota', 'provider-timeout']) {
    const r = recover(cls, { now: RECOVERY_NOW });
    assert.equal(r.action, 'wait');
    assert.equal(r.spendsBudget, false);
    assert.ok(r.timer.at > RECOVERY_NOW, `${cls} timer is in the future`);
    assert.equal(recover({ class: cls, retryAfterMs: 1234 }, { now: RECOVERY_NOW }).timer.at, RECOVERY_NOW + 1234);
  }
});

test('recover: invalid-output re-asks once for free, then falls back', () => {
  assert.deepEqual(recover({ class: 'invalid-output' }, { now: RECOVERY_NOW }), { action: 'reask', spendsBudget: false });
  assert.deepEqual(recover({ class: 'invalid-output', reasked: true }, { now: RECOVERY_NOW }), { action: 'fallback', spendsBudget: false });
});

test('recover: only ci-red spends budget among the table classes', () => {
  for (const cls of RECOVERY_CLASSES) {
    const spends = recover(cls, { now: RECOVERY_NOW }).spendsBudget;
    assert.equal(spends, cls === 'ci-red', cls);
  }
});

test('recover: unknown and prototype names hold and alert', () => {
  for (const cls of ['toString', '__proto__', 'constructor', 'no-such-class', 'unknown']) {
    assert.deepEqual(recover(cls, { now: RECOVERY_NOW }), { action: 'hold-and-alert', spendsBudget: false }, cls);
    assert.deepEqual(recover({ class: cls }, { now: RECOVERY_NOW }), { action: 'hold-and-alert', spendsBudget: false }, cls);
  }
});

const throwingCycle = async (root, error) => {
  openInbox(root).accept({ source_event_id: 'ev-1', kind: 'intake', issue: 7, payload: {}, receivedAt: RECOVERY_T0 });
  await cycleSteps({ root, inbox: openInbox(root), timers: openTimers(root), now: RECOVERY_T0, dispatchLine: () => { throw error; } });
};

for (const cls of [...RECOVERY_CLASSES, 'unknown']) {
  test(`daemon cycle survives a line failing with ${cls}: the recovery is applied, nothing is rethrown`, async () => {
    const root = await tmp();
    try {
      const error = Object.assign(new Error('line failed'), { failureClass: cls === 'unknown' ? undefined : cls, retryAfterMs: 5000 });
      await throwingCycle(root, error);
      const timers = openTimers(root).list();
      const items = openOutbox(root).items();
      if (cls === 'quota' || cls === 'provider-timeout') {
        assert.deepEqual(timers.map((t) => t.id), [`recover:${cls}:ev-1`]);
        assert.equal(timers[0].at, RECOVERY_T0 + 5000);
        assert.deepEqual(items, []);
      } else {
        assert.deepEqual(timers, []);
        assert.equal(items.length, 1);
        assert.deepEqual([items[0].id, items[0].kind, items[0].issue, items[0].payload.subtype, items[0].payload.class],
          [`notice:stall-alert:${cls}:ev-1`, 'notification', 7, 'stall-alert', cls]);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('a freeze of 2 h excluded from progress does not trip progress-stalled; without the exclusion it does', () => {
  const MIN = 60_000;
  const events = [{ type: 'progress', at: 0 }];
  const now = 150 * MIN;
  const freeze = [{ start: 10 * MIN, end: 130 * MIN }];
  assert.deepEqual(detectStalls({ events, now, config: { progressMinutes: 60, excluded: freeze } }), []);
  assert.deepEqual(detectStalls({ events, now, config: { progressMinutes: 60 } }).map((s) => s.signal), ['progress-stalled']);
});

test('#388 a recovery timer written for a failed line survives the same timer instance firing again', async () => {
  const root = await tmp();
  try {
    openInbox(root).accept({ source_event_id: 'ev-388', kind: 'intake', issue: 7, payload: {}, receivedAt: RECOVERY_T0 });
    const timers = openTimers(root);
    const error = Object.assign(new Error('quota'), { failureClass: 'quota', retryAfterMs: 5000 });
    await cycleSteps({ root, inbox: openInbox(root), timers, now: RECOVERY_T0, dispatchLine: () => { throw error; } });
    timers.fire(RECOVERY_T0 + 1);
    assert.deepEqual(timers.list().map((t) => t.id), ['recover:quota:ev-388']);
    assert.deepEqual(openTimers(root).list().map((t) => t.id), ['recover:quota:ev-388']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('#388 a wait recovery re-delivers the original failed event when its timer fires, not only a heartbeat', async () => {
  const root = await tmp();
  try {
    openInbox(root).accept({ source_event_id: 'ev-1', kind: 'intake', issue: 7, payload: { note: 'original' }, receivedAt: RECOVERY_T0 });
    const timers = openTimers(root);
    const error = Object.assign(new Error('quota'), { failureClass: 'quota', retryAfterMs: 5000 });
    await cycleSteps({ root, inbox: openInbox(root), timers, now: RECOVERY_T0, dispatchLine: () => { throw error; } });
    timers.fire(RECOVERY_T0 + 5000);
    const delivered = [];
    await cycleSteps({ root, inbox: openInbox(root), timers, now: RECOVERY_T0 + 5000, dispatchLine: (batch) => { delivered.push(batch); } });
    const events = delivered.flatMap((b) => b.events);
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].kind, events[0].issue, events[0].payload], ['intake', 7, { note: 'original' }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
