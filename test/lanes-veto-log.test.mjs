import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runLaneCycle } from '../runtime/lanes.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState, projectDir } from '../runtime/registry.ts';
import { readVetoJsonl } from '../scripts/rt-bench/sources.mjs';

// Build synthetic secret token via concatenation so this test file's own diff passes diffHasSecret.
const SYNTHETIC_SECRET_LINE = '+tok' + 'en=not-a-real-secret-value';

const SECRET_DIFF = [
  'diff --git a/config.env b/config.env',
  '--- a/config.env',
  '+++ b/config.env',
  '@@ -1 +1 @@',
  SYNTHETIC_SECRET_LINE,
].join('\n');

function makeForge(issues = [], extra = {}) {
  const addedLabels = [];
  const comments = [];
  return {
    addedLabels,
    comments,
    listIssues: async () => issues,
    addLabels: async (issue, labels) => { addedLabels.push({ issue, labels }); },
    removeLabels: async () => {},
    comment: async (issue, body) => { comments.push({ issue, body }); },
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

function makeGit(diff = '') {
  return {
    ensureWorktree: async () => '/tmp/wt',
    head: async () => 'headsha',
    ahead: async () => false,
    changedFiles: async () => ['config.env'],
    commitAll: async () => 'headsha',
    diff: async () => diff,
    pushLane: async () => { throw new Error('pushLane must not be called on secret-scan refusal'); },
    updateFromDefault: async () => ({ status: 'clean', head: 'headsha' }),
    status: async () => ({ dirty: [], stat: '' }),
  };
}

function makeConfig() {
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = 'npm test';
  config.maxFixRounds = 2;
  return config;
}

test('openPr appends a secret-leak veto row with issue ref on secret-scan refusal', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-veto-issue-'));
  try {
    const slug = 'acme__demo';
    const t0 = Date.parse('2026-12-12T16:20:00.000Z');
    const state = emptyState(1);
    state.usageCheckedAt = new Date(t0).toISOString();
    state.usageCache = null;
    state.lanes[0].issue = 42;
    state.lanes[0].stage = 'pr';
    state.lanes[0].pr = null;
    state.lanes[0].fixRound = 0;

    const issues = [
      { number: 42, title: 'Leak test', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' },
    ];
    const forge = makeForge(issues);
    const saved = [];

    const result = await runLaneCycle({
      home,
      slug,
      config: makeConfig(),
      state,
      save: async () => { saved.push(structuredClone(state.lanes[0])); },
      now: () => t0,
      git: makeGit(SECRET_DIFF),
      spawn: () => { throw new Error('stop after secret-scan refusal'); },
      forge,
    });

    assert.deepEqual(result, { restart: false });
    const afterOpenPr = saved.find((lane) => lane.stage === 'fix' && lane.lastFailure?.kind === 'secret-scan');
    assert.ok(afterOpenPr, 'expected openPr to transition lane to fix after secret-scan refusal');
    assert.equal(afterOpenPr.fixRound, 1);
    assert.equal(afterOpenPr.lastLog, 'secret scan refused the diff');

    const vetoPath = join(projectDir(home, slug), 'state', 'veto.jsonl');
    assert.equal(existsSync(vetoPath), true);
    const { events, malformed } = readVetoJsonl(readFileSync(vetoPath, 'utf8'));
    assert.equal(malformed, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].v, 1);
    assert.equal(events[0].kind, 'secret-leak');
    assert.equal(events[0].ref, 'issue:42');
    assert.equal(events[0].reason, 'secret scan refused the diff');
    assert.ok(events[0].at && !Number.isNaN(Date.parse(events[0].at)));
    assert.ok(events[0].id.startsWith('veto:secret-leak:issue:42:'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('openPr uses pr:<number> ref when lane already has a pull request', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-veto-pr-'));
  try {
    const slug = 'acme__demo';
    const t0 = Date.parse('2026-12-12T16:21:00.000Z');
    const state = emptyState(1);
    state.usageCheckedAt = new Date(t0).toISOString();
    state.usageCache = null;
    state.lanes[0].issue = 42;
    state.lanes[0].stage = 'pr';
    state.lanes[0].pr = 123;
    state.lanes[0].fixRound = 0;

    const issues = [
      { number: 42, title: 'Leak test with PR', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' },
    ];
    const forge = makeForge(issues);

    await runLaneCycle({
      home,
      slug,
      config: makeConfig(),
      state,
      save: async () => {},
      now: () => t0,
      git: makeGit(SECRET_DIFF),
      spawn: () => { throw new Error('stop after secret-scan refusal'); },
      forge,
    });

    const vetoPath = join(projectDir(home, slug), 'state', 'veto.jsonl');
    assert.equal(existsSync(vetoPath), true);
    const { events, malformed } = readVetoJsonl(readFileSync(vetoPath, 'utf8'));
    assert.equal(malformed, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'secret-leak');
    assert.equal(events[0].ref, 'pr:123');
    assert.equal(events[0].reason, 'secret scan refused the diff');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('veto.jsonl write failure does not abort the lane cycle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-veto-err-'));
  try {
    const slug = 'acme__demo';
    const dir = projectDir(home, slug);
    mkdirSync(dir, { recursive: true });
    // Block state/ directory creation by placing a regular file there.
    writeFileSync(join(dir, 'state'), 'not a directory\n');

    const t0 = Date.parse('2026-12-12T16:22:00.000Z');
    const state = emptyState(1);
    state.usageCheckedAt = new Date(t0).toISOString();
    state.usageCache = null;
    state.lanes[0].issue = 55;
    state.lanes[0].stage = 'pr';
    state.lanes[0].pr = null;
    state.lanes[0].fixRound = 0;

    const issues = [
      { number: 55, title: 'Leak survives veto log error', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' },
    ];
    const forge = makeForge(issues);
    const saved = [];

    const result = await runLaneCycle({
      home,
      slug,
      config: makeConfig(),
      state,
      save: async () => { saved.push(structuredClone(state.lanes[0])); },
      now: () => t0,
      git: makeGit(SECRET_DIFF),
      spawn: () => { throw new Error('stop after secret-scan refusal'); },
      forge,
    });

    assert.deepEqual(result, { restart: false });
    const afterOpenPr = saved.find((lane) => lane.stage === 'fix' && lane.lastFailure?.kind === 'secret-scan');
    assert.ok(afterOpenPr, 'expected openPr to transition lane to fix despite veto log error');
    assert.equal(afterOpenPr.fixRound, 1);
    assert.equal(afterOpenPr.lastLog, 'secret scan refused the diff');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('openPr handles secret-scan refusal cleanly when home or slug is omitted', async () => {
  const t0 = Date.parse('2026-12-12T16:23:00.000Z');
  const state = emptyState(1);
  state.usageCheckedAt = new Date(t0).toISOString();
  state.usageCache = null;
  state.lanes[0].issue = 66;
  state.lanes[0].stage = 'pr';
  state.lanes[0].pr = null;
  state.lanes[0].fixRound = 0;

  const issues = [
    { number: 66, title: 'Leak without home/slug', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' },
  ];
  const forge = makeForge(issues);
  const saved = [];

  const result = await runLaneCycle({
    config: makeConfig(),
    state,
    save: async () => { saved.push(structuredClone(state.lanes[0])); },
    now: () => t0,
    git: makeGit(SECRET_DIFF),
    spawn: () => { throw new Error('stop after secret-scan refusal'); },
    forge,
  });

  assert.deepEqual(result, { restart: false });
  const afterOpenPr = saved.find((lane) => lane.stage === 'fix' && lane.lastFailure?.kind === 'secret-scan');
  assert.ok(afterOpenPr, 'expected openPr to transition lane to fix when home/slug are omitted');
  assert.equal(afterOpenPr.fixRound, 1);
  assert.equal(afterOpenPr.lastLog, 'secret scan refused the diff');
});
