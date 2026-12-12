import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { addProject, appendQueueSnapshot, emptyState, projectDir, saveState } from '../../runtime/registry.ts';
import { openSupervisorInbox } from '../../runtime/supervisor-inbox.ts';
import { supervise } from '../../runtime/supervisor.ts';
import { collect } from '../../scripts/rt-bench.mjs';

function makeForge(issues = []) {
  return {
    listIssues: async () => issues,
    addLabels: async () => {},
    removeLabels: async () => {},
    comment: async () => {},
    listComments: async () => [],
    closeIssue: async () => {},
    findPull: async () => null,
    openPull: async () => ({ number: 1 }),
    checks: async () => [],
    failedLog: async () => '',
    merge: async () => {},
    defaultBranch: async () => 'main',
    defaultHead: async () => 'abc123',
    createIssue: async () => ({ number: 1 }),
    diff: async () => '',
  };
}

const noopSession = {
  async ensureAlive() {},
  async deliver() {},
};

const realIo = {
  async readText(path) {
    try {
      return await readFile(path, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  },
};

test('supervise appends queue-snapshot.jsonl per cycle and rt-bench collect reads fresh asOf', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-qsnap-'));
  const checkout = mkdtempSync(join(tmpdir(), 'rt-qsnap-repo-'));
  try {
    const slug = 'acme__demo';
    await addProject(home, { slug, owner: 'acme', repo: 'demo', checkout });
    const dir = projectDir(home, slug);
    const snapPath = join(dir, 'state', 'queue-snapshot.jsonl');

    const t0 = Date.parse('2026-12-11T20:00:00.000Z');
    const state = emptyState(3);
    await saveState(home, slug, state);

    // Cycle 1: three idle lanes, zero open issues.
    const rc1 = await supervise({
      home,
      once: true,
      now: () => t0,
      openForge: async () => makeForge([]),
      session: noopSession,
    });
    assert.equal(rc1, 0);

    const rows1 = readFileSync(snapPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows1.length, 1);
    assert.deepEqual(rows1[0], {
      at: '2026-12-11T20:00:00.000Z',
      running: 0,
      claimable: 0,
      depBlocked: 0,
      mainRed: false,
      quotaWait: false,
      frozen: false,
    });

    // Cycle 2: lane 1 has claimed #10; #11 is claimable rt:go; #12 is rt:go with pending inbox item;
    // #13 is rt:go + rt:blocked; quota pause is active.
    const t1 = Date.parse('2026-12-11T20:05:00.000Z');
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'implement';
    state.pauseUntil = '2026-12-11T21:00:00.000Z';
    await saveState(home, slug, state);
    openSupervisorInbox(home, { now: () => t1 }).enqueue({ kind: 'ask', issue: 12, slug, title: 'pending ask' });

    const rc2 = await supervise({
      home,
      once: true,
      now: () => t1,
      openForge: async () => makeForge([
        { number: 10, title: 'active', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' },
        { number: 11, title: 'ready', body: '', labels: ['rt:go'], state: 'open' },
        { number: 12, title: 'pending inbox', body: '', labels: ['rt:go'], state: 'open' },
        { number: 13, title: 'blocked', body: '', labels: ['rt:go', 'rt:blocked'], state: 'open' },
      ]),
      session: noopSession,
    });
    assert.equal(rc2, 0);

    const rows2 = readFileSync(snapPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows2.length, 2);
    assert.deepEqual(rows2[1], {
      at: '2026-12-11T20:05:00.000Z',
      running: 1,
      claimable: 1,
      depBlocked: 0,
      mainRed: false,
      quotaWait: true,
      frozen: false,
    });

    const sources = await collect(realIo, checkout, { projectDir: dir });
    assert.equal(sources.queueSnapshot.asOf, t1);
    assert.equal(sources.queueSnapshot.events.length, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test('appendQueueSnapshot never throws when state/ cannot be created', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-qsnap-err-'));
  try {
    const slug = 'acme__blocked';
    const dir = projectDir(home, slug);
    await addProject(home, { slug, owner: 'acme', repo: 'blocked', checkout: home });
    // Put a regular file at `state` so mkdir(state) fails with EEXIST/ENOTDIR.
    writeFileSync(join(dir, 'state'), 'not a directory');
    await assert.doesNotReject(() => appendQueueSnapshot(home, slug, {
      at: '2026-12-11T20:00:00.000Z',
      running: 0,
      claimable: 0,
      depBlocked: 0,
      mainRed: false,
      quotaWait: false,
      frozen: false,
    }));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
