import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runLaneCycle } from '../runtime/lanes.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState, projectDir } from '../runtime/registry.ts';
import { formatSchedSpawn } from '../scripts/rt-bench/sources.mjs';

function makeForge(issues = [], extra = {}) {
  const addedLabels = [];
  return {
    addedLabels,
    listIssues: async () => issues,
    addLabels: async (issue, labels) => { addedLabels.push({ issue, labels }); },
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
    ...extra,
  };
}

function makeGit() {
  return {
    ensureWorktree: async () => '/tmp/wt',
    head: async () => 'headsha',
    ahead: async () => false,
    changedFiles: async () => [],
    commitAll: async () => 'headsha',
    diff: async () => '',
    pushLane: async () => {},
    updateFromDefault: async () => ({ status: 'clean', head: 'headsha' }),
    status: async () => ({ dirty: [], stat: '' }),
  };
}

function makeConfig() {
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = 'npm test';
  return config;
}

test('runLaneCycle appends a sched.log spawn line with claimed issue and 0-based lane slot', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-sched-log-'));
  try {
    const slug = 'acme__demo';
    const t0 = Date.parse('2026-12-12T16:00:00.000Z');
    const nowIso = new Date(t0).toISOString();
    const state = emptyState(2);
    state.usageCheckedAt = nowIso;
    state.usageCache = null;

    const issues = [
      { number: 101, title: 'First issue', body: '', labels: ['rt:go'], state: 'open' },
      { number: 202, title: 'Second issue', body: '', labels: ['rt:go'], state: 'open' },
    ];
    const forge = makeForge(issues);
    const logs = [];

    await runLaneCycle({
      home,
      slug,
      config: makeConfig(),
      state,
      save: async () => {},
      now: () => t0,
      log: (line) => logs.push(line),
      git: makeGit(),
      spawn: () => { throw new Error('stop after claim'); },
      forge,
    });

    assert.equal(state.lanes[0].issue, 101);
    assert.equal(state.lanes[1].issue, 202);

    const logPath = join(projectDir(home, slug), 'state', 'sched.log');
    assert.equal(existsSync(logPath), true);
    const lines = readFileSync(logPath, 'utf8').trimEnd().split('\n');
    assert.deepEqual(lines, [
      formatSchedSpawn({ at: nowIso, worker: 101, slot: 0 }),
      formatSchedSpawn({ at: nowIso, worker: 202, slot: 1 }),
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runLaneCycle uses the actual numeric slot when an earlier lane is occupied', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-sched-slot-'));
  try {
    const slug = 'acme__demo';
    const t0 = Date.parse('2026-12-12T16:05:00.000Z');
    const nowIso = new Date(t0).toISOString();
    const state = emptyState(2);
    state.usageCheckedAt = nowIso;
    state.usageCache = null;
    state.lanes[0].issue = 50;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].head = 'abc';

    const issues = [
      { number: 50, title: 'Already held', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' },
      { number: 77, title: 'Claimed on slot 1', body: '', labels: ['rt:go'], state: 'open' },
    ];
    const forge = makeForge(issues, {
      checks: async () => [{ name: 'ci', status: 'in_progress', conclusion: null }],
    });

    await runLaneCycle({
      home,
      slug,
      config: makeConfig(),
      state,
      save: async () => {},
      now: () => t0,
      git: makeGit(),
      spawn: () => { throw new Error('stop after claim'); },
      forge,
    });

    assert.equal(state.lanes[1].issue, 77);
    const logPath = join(projectDir(home, slug), 'state', 'sched.log');
    const lines = readFileSync(logPath, 'utf8').trimEnd().split('\n');
    assert.deepEqual(lines, [
      formatSchedSpawn({ at: nowIso, worker: 77, slot: 1 }),
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('sched.log write failure never blocks claiming or aborts the lane cycle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-sched-err-'));
  try {
    const slug = 'acme__demo';
    const dir = projectDir(home, slug);
    mkdirSync(dir, { recursive: true });
    // Block state/ directory creation by placing a regular file there.
    writeFileSync(join(dir, 'state'), 'not a directory\n');

    const t0 = Date.parse('2026-12-12T16:10:00.000Z');
    const nowIso = new Date(t0).toISOString();
    const state = emptyState(1);
    state.usageCheckedAt = nowIso;
    state.usageCache = null;

    const issues = [
      { number: 88, title: 'Claim survives log error', body: '', labels: ['rt:go'], state: 'open' },
    ];
    const forge = makeForge(issues);
    const logs = [];

    const result = await runLaneCycle({
      home,
      slug,
      config: makeConfig(),
      state,
      save: async () => {},
      now: () => t0,
      log: (line) => logs.push(line),
      git: makeGit(),
      spawn: () => { throw new Error('stop after claim'); },
      forge,
    });

    assert.deepEqual(result, { restart: false });
    assert.equal(state.lanes[0].issue, 88);
    assert.deepEqual(forge.addedLabels, [{ issue: 88, labels: ['rt:wip'] }]);
    assert.ok(logs.some((line) => line.includes('claimed #88')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runLaneCycle claims normally when home or slug is omitted', async () => {
  const t0 = Date.parse('2026-12-12T16:15:00.000Z');
  const nowIso = new Date(t0).toISOString();
  const state = emptyState(1);
  state.usageCheckedAt = nowIso;
  state.usageCache = null;

  const issues = [
    { number: 99, title: 'No home or slug', body: '', labels: ['rt:go'], state: 'open' },
  ];
  const forge = makeForge(issues);

  const result = await runLaneCycle({
    config: makeConfig(),
    state,
    save: async () => {},
    now: () => t0,
    git: makeGit(),
    spawn: () => { throw new Error('stop after claim'); },
    forge,
  });

  assert.deepEqual(result, { restart: false });
  assert.equal(state.lanes[0].issue, 99);
  assert.deepEqual(forge.addedLabels, [{ issue: 99, labels: ['rt:wip'] }]);
});
