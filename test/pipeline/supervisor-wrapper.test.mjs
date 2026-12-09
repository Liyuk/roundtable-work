import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { runProjectCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig, writeProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, saveState, writePendingPin } from '../../runtime/registry.ts';
import { collectSupervisorSnapshot } from '../../runtime/supervisor-control.ts';
import { supervise, UPGRADE_RESTART_EXIT } from '../../runtime/supervisor.ts';
import { readActiveSha, recordSupervisedStart, writeActiveSha, writePreviousSha } from '../../runtime/upgrade.ts';

test('supervise wakes session with pending inbox and tick events and marks inbox applied', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-wake-'));
  try {
    const inbox = openInbox(home);
    inbox.append({ id: 'ev-1', kind: 'issue_ready', body: { issue: 42 } });

    const calls = [];
    const delivered = [];
    const code = await supervise({
      home,
      once: true,
      now: () => 1_700_000_000_000,
      session: {
        async ensureAlive() {
          calls.push('ensureAlive');
        },
        async deliver(events) {
          calls.push('deliver');
          delivered.push(events);
        },
      },
    });

    assert.equal(code, 0);
    assert.deepEqual(calls, ['ensureAlive', 'deliver']);
    assert.equal(delivered.length, 1);
    assert.deepEqual(
      delivered[0].map((e) => ({ id: e.id, kind: e.kind })),
      [
        { id: 'ev-1', kind: 'issue_ready' },
        { id: 'tick:1700000000000', kind: 'tick' },
      ],
    );
    assert.equal(openInbox(home).applied('ev-1'), true);

    // Second wakeup only delivers a new tick, not the already-applied inbox row.
    const secondDelivered = [];
    const secondCode = await supervise({
      home,
      once: true,
      now: () => 1_700_000_300_000,
      session: {
        async ensureAlive() {},
        async deliver(events) {
          secondDelivered.push(events);
        },
      },
    });
    assert.equal(secondCode, 0);
    assert.deepEqual(
      secondDelivered[0].map((e) => e.id),
      ['tick:1700000300000'],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise leaves inbox pending on delivery error and retries on next wakeup', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-retry-'));
  try {
    const inbox = openInbox(home);
    inbox.append({ id: 'ev-retry', kind: 'webhook', body: { delivery: 'd1' } });

    let attempts = 0;
    const errors = [];
    const deliveredBatches = [];
    const sleeps = [];

    const code = await supervise({
      home,
      cycleMs: 1234,
      now: () => 1_700_000_000_000 + attempts * 1000,
      sleep: async (ms) => { sleeps.push(ms); },
      onError: (err) => { errors.push(err instanceof Error ? err.message : String(err)); },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          attempts += 1;
          if (attempts === 1) throw new Error('session disconnected');
          deliveredBatches.push(events);
          return { restart: true };
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(attempts, 2);
    assert.deepEqual(errors, ['session disconnected']);
    assert.deepEqual(sleeps, [1234]);
    assert.equal(deliveredBatches.length, 1);
    assert.equal(deliveredBatches[0][0].id, 'ev-retry');
    assert.equal(openInbox(home).applied('ev-retry'), true);

    const logText = readFileSync(join(home, '.roundtable', 'logs', 'supervisor.log'), 'utf8');
    assert.match(logText, /session disconnected/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise installs upgradeSha and exits with UPGRADE_RESTART_EXIT', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-upgrade-'));
  try {
    const installed = [];
    const code = await supervise({
      home,
      now: () => 1_700_000_000_000,
      installPin: async (checkout, sha) => {
        installed.push({ checkout, sha });
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          return { upgradeSha: 'deadbeef', upgradeCheckout: '/tmp/repo' };
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(installed, [{ checkout: '/tmp/repo', sha: 'deadbeef' }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('launchd crash-restart budget triggers rollbackPending before waking supervisor session', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-rollback-'));
  try {
    const releases = join(home, 'releases');
    mkdirSync(join(releases, 'newsha', 'bin'), { recursive: true });
    writeFileSync(join(releases, 'newsha', 'bin', 'roundtable.ts'), '#!/usr/bin/env node\n');
    await writePreviousSha(releases, 'oldsha');
    await writeActiveSha(releases, 'newsha');
    await writePendingPin(home, { sha: 'newsha', slug: 'acme__widget', issue: 77 });

    const startsAt = join(home, '.roundtable', 'supervisor-starts');
    for (let i = 0; i < 5; i += 1) await recordSupervisedStart(startsAt);

    let sessionWoken = false;
    const rollbacks = [];
    const createdIssues = [];

    const code = await supervise({
      home,
      env: { ...process.env, ROUNDTABLE_SUPERVISOR: 'launchd' },
      entryPath: join(releases, 'newsha', 'bin', 'roundtable.ts'),
      releasesRoot: releases,
      once: true,
      upgradeForge: {
        async defaultBranchHead() { return 'oldsha'; },
        async createIssue(input) {
          createdIssues.push(input);
          return { number: 101 };
        },
      },
      onRollback: async (pending) => { rollbacks.push(pending); },
      session: {
        async ensureAlive() { sessionWoken = true; },
        async deliver() { sessionWoken = true; },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(sessionWoken, false);
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].issue, 77);
    assert.equal(await readActiveSha(releases), 'oldsha');
    assert.equal(createdIssues.length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runProjectCycle lives in runtime/lanes.ts as a function for supervisor-directed lane workers', () => {
  assert.equal(typeof runProjectCycle, 'function');
});

test('supervise skips no-op ticks when fingerprint is unchanged, delivers on queue-empty transition and 6h heartbeat', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-tickskip-'));
  try {
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'implement';
    await saveState(home, project.slug, state);

    const issues = [{ number: 10, title: 'Busy', body: '', labels: ['rt:wip'], state: 'open' }];
    const forge = {
      async listIssues() { return issues; },
      async addLabels() {},
      async removeLabels() {},
      async comment() {},
      async listComments() { return []; },
      async findPull() { return null; },
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'abc'; },
      async checks() { return []; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 1 }; },
      async createIssue() { return { number: 99 }; },
      async diff() { return ''; },
    };

    const t0 = 1_700_000_000_000;
    const SIX_HOURS = 6 * 60 * 60 * 1000;
    const times = [
      t0,                       // 1. initial tick (lane busy) -> DELIVER
      t0 + 300_000,             // 2. unchanged, lane still busy -> SKIP
      t0 + 600_000,             // 3. lane became idle & queue empty -> DELIVER (transition)
      t0 + 900_000,             // 4. unchanged, queue still empty -> SKIP
      t0 + 600_000 + SIX_HOURS, // 5. 6h heartbeat due -> DELIVER
      t0 + 900_000 + SIX_HOURS, // 6. unchanged, < 6h since heartbeat -> SKIP
      t0 + 1_200_000 + SIX_HOURS, // 7. pending inbox event -> DELIVER and exit
    ];
    let idx = 0;
    const deliveredAt = [];
    const inbox = openInbox(home);

    const code = await supervise({
      home,
      inbox,
      openForge: async () => forge,
      now: () => times[Math.min(idx, times.length - 1)],
      sleep: async () => {
        idx += 1;
        if (idx === 2) {
          // Transition to idle + empty queue
          state.lanes[0].issue = null;
          state.lanes[0].stage = null;
          await saveState(home, project.slug, state);
          issues.length = 0;
        } else if (idx === 6) {
          inbox.append({ id: 'ev-wake', kind: 'webhook', body: { ok: true } });
        }
      },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          deliveredAt.push(events.map((e) => e.id));
          if (events.some((e) => e.id === 'ev-wake')) return { restart: true };
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(deliveredAt, [
      [`tick:${t0}`],
      [`tick:${t0 + 600_000}`],
      [`tick:${t0 + 600_000 + SIX_HOURS}`],
      ['ev-wake', `tick:${t0 + 1_200_000 + SIX_HOURS}`],
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('collectSupervisorSnapshot fingerprint changes when a lane PR CI phase changes between pending, green, and red', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-ciphase-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-pr-42';
    await saveState(home, project.slug, state);

    let currentChecks = [{ name: 'ci', status: 'in_progress', conclusion: null }];
    const forge = {
      async listIssues() { return [{ number: 10, title: 'PR active', body: '', labels: ['rt:wip'], state: 'open' }]; },
      async addLabels() {},
      async removeLabels() {},
      async comment() {},
      async listComments() { return []; },
      async findPull(branch) {
        return branch === 'rt/10'
          ? { number: 42, branch, headSha: 'sha-pr-42', merged: false, body: '' }
          : null;
      },
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'abc'; },
      async checks() { return currentChecks; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 42 }; },
      async createIssue() { return { number: 99 }; },
      async diff() { return ''; },
    };

    const snapPending1 = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    const snapPending2 = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.equal(snapPending1.fingerprint, snapPending2.fingerprint);

    currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
    const snapGreen = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.notEqual(snapGreen.fingerprint, snapPending1.fingerprint);

    currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'failure' }];
    const snapRed = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.notEqual(snapRed.fingerprint, snapPending1.fingerprint);
    assert.notEqual(snapRed.fingerprint, snapGreen.fingerprint);

    // Falls back to forge.findPull when lane.head is null.
    state.lanes[0].head = null;
    await saveState(home, project.slug, state);
    const snapFallbackRed = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.equal(snapFallbackRed.fingerprint, snapRed.fingerprint);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise wakes when a lane PR CI phase transitions to green or red', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-ciwake-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-pr-42';
    await saveState(home, project.slug, state);

    let currentChecks = [{ name: 'ci', status: 'in_progress', conclusion: null }];
    const forge = {
      async listIssues() { return [{ number: 10, title: 'PR active', body: '', labels: ['rt:wip'], state: 'open' }]; },
      async addLabels() {},
      async removeLabels() {},
      async comment() {},
      async listComments() { return []; },
      async findPull() { return null; },
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'abc'; },
      async checks() { return currentChecks; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 42 }; },
      async createIssue() { return { number: 99 }; },
      async diff() { return ''; },
    };

    const t0 = 1_700_000_000_000;
    const times = [
      t0,             // 1. initial tick (pending) -> DELIVER
      t0 + 300_000,   // 2. still pending -> SKIP
      t0 + 600_000,   // 3. CI -> green -> DELIVER
      t0 + 900_000,   // 4. still green -> SKIP
      t0 + 1_200_000, // 5. CI -> red -> DELIVER and exit
    ];
    let idx = 0;
    const deliveredAt = [];

    const code = await supervise({
      home,
      inbox: openInbox(home),
      openForge: async () => forge,
      now: () => times[Math.min(idx, times.length - 1)],
      sleep: async () => {
        idx += 1;
        if (idx === 2) {
          currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
        } else if (idx === 4) {
          currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'failure' }];
        }
      },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          deliveredAt.push(events.map((e) => e.id));
          if (idx === 4) return { restart: true };
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(deliveredAt, [
      [`tick:${t0}`],
      [`tick:${t0 + 600_000}`],
      [`tick:${t0 + 1_200_000}`],
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
