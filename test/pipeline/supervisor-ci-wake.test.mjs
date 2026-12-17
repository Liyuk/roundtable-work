import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { defaultProjectConfig, writeProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, saveState } from '../../runtime/registry.ts';
import { collectSupervisorSnapshot, executeSupervisorActions } from '../../runtime/supervisor-control.ts';
import { DEFAULT_CI_POLL_MS, DEFAULT_CYCLE_MS, runRegisteredCycles, supervise, UPGRADE_RESTART_EXIT } from '../../runtime/supervisor.ts';

function makeCiForge(getChecks, getHeadSha = () => 'sha-1') {
  return {
    async listIssues() {
      return [{ number: 10, title: 'PR active', body: '', labels: ['rt:wip'], state: 'open' }];
    },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async findPull(branch) {
      return branch === 'rt/10'
        ? { number: 42, branch, headSha: getHeadSha(), merged: false, body: '' }
        : null;
    },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'abc'; },
    async checks(sha) { return getChecks(sha); },
    async failedLog() { return ''; },
    async merge() {},
    async openPull() { return { number: 42 }; },
    async createIssue() { return { number: 99 }; },
    async diff() { return ''; },
  };
}

test('collectSupervisorSnapshot includes headSha in fingerprint and reports hasCiWaitLanes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-ci-fp-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-1';
    await saveState(home, project.slug, state);

    const forge = makeCiForge(() => [{ name: 'ci', status: 'in_progress', conclusion: null }]);
    const snap1 = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.equal(snap1.hasCiWaitLanes, true);

    state.lanes[0].head = 'sha-2';
    await saveState(home, project.slug, state);
    const snap2 = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.notEqual(snap2.fingerprint, snap1.fingerprint);

    state.lanes[0].stage = 'review';
    await saveState(home, project.slug, state);
    const snapReview = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.equal(snapReview.hasCiWaitLanes, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise interrupts cycleMs sleep and delivers a tick when CI changes from pending to green', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-ci-green-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-1';
    await saveState(home, project.slug, state);

    let checksCalls = 0;
    let currentChecks = [{ name: 'ci', status: 'in_progress', conclusion: null }];
    const forge = makeCiForge(() => {
      checksCalls += 1;
      if (checksCalls >= 3) {
        currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
      }
      return currentChecks;
    });

    const delivered = [];
    let now = 1_700_000_000_000;
    const startedAt = Date.now();
    const code = await supervise({
      home,
      cycleMs: 60_000,
      ciPollMs: 25,
      openForge: async () => forge,
      now: () => {
        now += 1000;
        return now;
      },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          delivered.push(events.map((e) => e.id));
          if (delivered.length === 2) {
            return { restart: true };
          }
        },
      },
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(delivered.length, 2);
    assert.ok(checksCalls >= 3, `expected >= 3 CI polls, got ${checksCalls}`);
    assert.ok(elapsedMs < 5000, `expected CI green wake well before cycleMs, took ${elapsedMs}ms`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise interrupts cycleMs sleep and delivers a tick when CI changes from pending to red', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-ci-red-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-1';
    await saveState(home, project.slug, state);

    let checksCalls = 0;
    let currentChecks = [{ name: 'ci', status: 'in_progress', conclusion: null }];
    const forge = makeCiForge(() => {
      checksCalls += 1;
      if (checksCalls >= 3) {
        currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'failure' }];
      }
      return currentChecks;
    });

    const delivered = [];
    let now = 1_700_000_000_000;
    const startedAt = Date.now();
    const code = await supervise({
      home,
      cycleMs: 60_000,
      ciPollMs: 25,
      openForge: async () => forge,
      now: () => {
        now += 1000;
        return now;
      },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          delivered.push(events.map((e) => e.id));
          if (delivered.length === 2) {
            return { restart: true };
          }
        },
      },
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(delivered.length, 2);
    assert.ok(checksCalls >= 3, `expected >= 3 CI polls, got ${checksCalls}`);
    assert.ok(elapsedMs < 5000, `expected CI red wake well before cycleMs, took ${elapsedMs}ms`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise shortens sleep to 60s during ci-wait without waking model on unchanged CI, and preserves 6h heartbeat', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-ci-skip-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'pr';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-1';
    await saveState(home, project.slug, state);

    let currentChecks = [{ name: 'ci', status: 'in_progress', conclusion: null }];
    let checksCalls = 0;
    const forge = makeCiForge(() => {
      checksCalls += 1;
      return currentChecks;
    });

    const t0 = 1_700_000_000_000;
    const SIX_HOURS = 6 * 60 * 60 * 1000;
    const times = [
      t0,                         // 1. initial tick (stage pr -> advance moves to ci-wait) -> DELIVER
      t0 + 60_000,                // 2. stage ci-wait, ciPhase pending (changed from pr) -> DELIVER
      t0 + 120_000,               // 3. unchanged ci-wait pending -> SKIP
      t0 + 180_000,               // 4. unchanged ci-wait pending -> SKIP
      t0 + 60_000 + SIX_HOURS,    // 5. 6h heartbeat due -> DELIVER
      t0 + 120_000 + SIX_HOURS,   // 6. unchanged ci-wait pending -> SKIP
      t0 + 180_000 + SIX_HOURS,   // 7. CI turns green -> DELIVER
      t0 + 480_000 + SIX_HOURS,   // 8. pending inbox event -> DELIVER and exit
    ];
    let idx = 0;
    const sleepDurations = [];
    const deliveredAt = [];
    const inbox = openInbox(home);

    const code = await supervise({
      home,
      inbox,
      openForge: async () => forge,
      now: () => times[Math.min(idx, times.length - 1)],
      sleep: async (ms) => {
        sleepDurations.push(ms);
        idx += 1;
        if (idx === 6) {
          currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
        } else if (idx === 7) {
          inbox.append({ id: 'ev-done', kind: 'webhook', body: { ok: true } });
        }
      },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          deliveredAt.push(events.map((e) => e.id));
          if (deliveredAt.length === 1) {
            // Simulate advance moving lane into ci-wait during the first tick.
            state.lanes[0].stage = 'ci-wait';
            await saveState(home, project.slug, state);
          }
          if (events.some((e) => e.id === 'ev-done')) {
            return { restart: true };
          }
          if (deliveredAt.length === 4) {
            // Simulate advance moving lane out of ci-wait to review.
            state.lanes[0].stage = 'review';
            await saveState(home, project.slug, state);
          }
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(checksCalls, 8);
    assert.deepEqual(sleepDurations, [
      DEFAULT_CI_POLL_MS,
      DEFAULT_CI_POLL_MS,
      DEFAULT_CI_POLL_MS,
      DEFAULT_CI_POLL_MS,
      DEFAULT_CI_POLL_MS,
      DEFAULT_CI_POLL_MS,
      DEFAULT_CYCLE_MS,
    ]);
    assert.deepEqual(deliveredAt, [
      [`tick:${t0}`],
      [`tick:${t0 + 60_000}`],
      [`tick:${t0 + 60_000 + SIX_HOURS}`],
      [`tick:${t0 + 180_000 + SIX_HOURS}`],
      ['ev-done', `tick:${t0 + 480_000 + SIX_HOURS}`],
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runRegisteredCycles and executeSupervisorActions report advanceFailed when a project cycle throws', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-adv-fail-'));
  try {
    const config = defaultProjectConfig();
    await writeProjectConfig(home, config);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const failCycle = await runRegisteredCycles(home, {
      advanceProject: async () => {
        throw new Error('transient GraphQL failure');
      },
    });
    assert.deepEqual(failCycle, { restart: false, failed: true });

    const wakeFail = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: () => runRegisteredCycles(home, {
        advanceProject: async () => {
          throw new Error('transient GraphQL failure');
        },
      }),
    });
    assert.equal(wakeFail.advanceFailed, true);

    const wakeOk = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: () => runRegisteredCycles(home, {
        advanceProject: async () => ({ restart: false }),
      }),
    });
    assert.equal(wakeOk.advanceFailed, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise schedules bounded backoff retries when advance fails on unchanged fingerprint and resets on success', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-adv-backoff-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-1';
    await saveState(home, project.slug, state);

    const forge = makeCiForge(() => [{ name: 'ci', status: 'in_progress', conclusion: null }]);
    const inbox = openInbox(home);

    let nowMs = 1_700_000_000_000;
    const sleepDurations = [];
    const deliveredAt = [];
    let attempt = 0;

    const code = await supervise({
      home,
      inbox,
      cycleMs: 300_000,
      ciPollMs: 60_000,
      retryBaseMs: 10_000,
      retryMaxMs: 25_000,
      openForge: async () => forge,
      now: () => nowMs,
      sleep: async (ms) => {
        sleepDurations.push(ms);
        nowMs += ms;
        if (sleepDurations.length === 5) {
          inbox.append({ id: 'ev-exit', kind: 'webhook', body: { ok: true } });
        }
      },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          deliveredAt.push(events.map((e) => e.id));
          if (events.some((e) => e.id === 'ev-exit')) {
            return { restart: true };
          }
          attempt += 1;
          if (attempt <= 3) {
            return { advanceFailed: true };
          }
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(sleepDurations, [10_000, 20_000, 25_000, 60_000, 60_000]);
    assert.equal(deliveredAt.length, 5);
    assert.ok(deliveredAt[4].includes('ev-exit'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
