import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runLaneCycle } from '../runtime/lanes.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState, projectDir } from '../runtime/registry.ts';
import { formatSchedStage, readRunsStages } from '../scripts/rt-bench/sources.mjs';

function makeConfig() {
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = 'npm test';
  config.lanes = 1;
  config.maxFixRounds = 2;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

function makeSpawn(handler) {
  return (command, args, options = {}) => {
    const answer = handler({ command, args, options });
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (answer.stderr) handle.onErr?.(Buffer.from(answer.stderr));
      if (answer.stdout) handle.onOut?.(Buffer.from(answer.stdout));
      handle.onClose?.(answer.code ?? 0, null);
    });
    return handle;
  };
}

function makeForge(issue, extra = {}) {
  let openedPull = false;
  return {
    listIssues: async () => [issue],
    addLabels: async () => {},
    removeLabels: async () => {},
    comment: async () => {},
    listComments: async () => [],
    closeIssue: async () => {},
    findPull: async () => (openedPull
      ? { number: 10, branch: `rt/${issue.number}`, headSha: 'sha-1', merged: false, body: `Closes #${issue.number}\n` }
      : null),
    openPull: async () => {
      openedPull = true;
      return { number: 10 };
    },
    checks: async () => [{ name: 'ci', status: 'queued', conclusion: null, runId: 'run-1' }],
    failedLog: async () => '',
    merge: async () => {},
    defaultBranch: async () => 'main',
    defaultHead: async () => 'sha-main',
    createIssue: async () => ({ number: 1 }),
    diff: async () => '',
    ...extra,
  };
}

function makeGit(wt, extra = {}) {
  return {
    ensureWorktree: async () => wt,
    head: async () => 'sha-1',
    ahead: async () => true,
    changedFiles: async () => [],
    commitAll: async () => 'sha-1',
    diff: async () => '',
    pushLane: async () => {},
    updateFromDefault: async () => ({ status: 'clean', head: 'sha-1' }),
    status: async () => ({ dirty: [], stat: '' }),
    ...extra,
  };
}

function makeState(issue, stage, nowIso) {
  const state = emptyState(1);
  state.usageCheckedAt = nowIso;
  state.usageCache = null;
  state.lanes[0] = {
    ...state.lanes[0],
    issue: issue.number,
    title: issue.title,
    stage,
    fixRound: 0,
    failedRounds: 0,
    startedAt: nowIso,
    pr: null,
    head: 'sha-0',
    reviewedHead: null,
  };
  return state;
}

function harnessOutput(status) {
  return JSON.stringify({
    runId: 'r1',
    status,
    verdict: 'pass',
    head: 'sha-1',
    artifacts: [],
    evidence: status === 'ok' ? ['done'] : [`failed with ${status}`],
    usage: { input: 10, output: 5, parseOk: true },
  });
}

test('recordReceipt emits sched.log stage line for local-check ok matching readRunsStages', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-sched-stage-ok-'));
  const wt = mkdtempSync(join(tmpdir(), 'rt-wt-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  });

  const slug = 'acme__demo';
  const t0 = Date.parse('2026-12-12T17:00:00.000Z');
  const nowIso = new Date(t0).toISOString();
  const issue = { number: 1077, title: 'Stage ok', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' };
  const state = makeState(issue, 'local-check', nowIso);

  await runLaneCycle({
    home,
    slug,
    config: makeConfig(),
    state,
    save: async () => {},
    now: () => t0,
    git: makeGit(wt),
    spawn: makeSpawn(() => ({ code: 0, stdout: 'ok\n' })),
    forge: makeForge(issue),
  });

  const schedPath = join(projectDir(home, slug), 'state', 'sched.log');
  assert.equal(existsSync(schedPath), true);
  const lines = readFileSync(schedPath, 'utf8').trimEnd().split('\n');
  assert.deepEqual(lines, [
    formatSchedStage({ at: nowIso, worker: 1077, rc: 0, finalState: 'ok' }),
  ]);

  const runsPath = join(projectDir(home, slug), 'logs', 'runs.jsonl');
  const parsed = readRunsStages(readFileSync(runsPath, 'utf8'));
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].worker, 1077);
  assert.equal(parsed.events[0].rc, 0);
  assert.equal(parsed.events[0].finalState, 'ok');
});

test('recordReceipt emits sched.log stage line using checkExit for local-check failures', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-sched-stage-exit-'));
  const wt = mkdtempSync(join(tmpdir(), 'rt-wt-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  });

  const slug = 'acme__demo';
  const t0 = Date.parse('2026-12-12T17:05:00.000Z');
  const nowIso = new Date(t0).toISOString();
  const issue = { number: 1078, title: 'Stage exit', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' };
  const state = makeState(issue, 'local-check', nowIso);
  const config = makeConfig();
  config.maxFixRounds = 1;

  await runLaneCycle({
    home,
    slug,
    config,
    state,
    save: async () => {},
    now: () => t0,
    git: makeGit(wt),
    spawn: makeSpawn(({ command }) => {
      if (command === 'sh') return { code: 2, stderr: 'check failed\n' };
      return { code: 0, stdout: harnessOutput('error') };
    }),
    forge: makeForge(issue),
  });

  const schedPath = join(projectDir(home, slug), 'state', 'sched.log');
  const lines = readFileSync(schedPath, 'utf8').trimEnd().split('\n');
  assert.deepEqual(lines, [
    formatSchedStage({ at: nowIso, worker: 1078, rc: 2, finalState: 'error' }),
    formatSchedStage({ at: nowIso, worker: 1078, rc: 1, finalState: 'error' }),
  ]);

  const runsPath = join(projectDir(home, slug), 'logs', 'runs.jsonl');
  const parsed = readRunsStages(readFileSync(runsPath, 'utf8'));
  assert.deepEqual(
    parsed.events.map((e) => ({ worker: e.worker, rc: e.rc, finalState: e.finalState })),
    [
      { worker: 1078, rc: 2, finalState: 'error' },
      { worker: 1078, rc: 1, finalState: 'error' },
    ],
  );
});

test('recordReceipt maps implement timeout, error, and ok statuses matching readRunsStages', async (t) => {
  const cases = [
    { status: 'timeout', expectedRc: 124 },
    { status: 'error', expectedRc: 1 },
    { status: 'ok', expectedRc: 0 },
  ];

  for (const { status, expectedRc } of cases) {
    const home = mkdtempSync(join(tmpdir(), `rt-lanes-sched-stage-${status}-`));
    const wt = mkdtempSync(join(tmpdir(), 'rt-wt-'));
    t.after(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    });

    const slug = 'acme__demo';
    const t0 = Date.parse('2026-12-12T17:10:00.000Z');
    const nowIso = new Date(t0).toISOString();
    const issue = { number: 42, title: `Status ${status}`, body: '', labels: ['rt:go', 'rt:wip'], state: 'open' };
    const state = makeState(issue, 'implement', nowIso);
    const config = makeConfig();
    config.checkCommand = '';

    await runLaneCycle({
      home,
      slug,
      config,
      state,
      save: async () => {},
      now: () => t0,
      git: makeGit(wt, { ahead: async () => false }),
      spawn: makeSpawn(() => ({ code: 0, stdout: harnessOutput(status) })),
      forge: makeForge(issue),
    });

    const schedPath = join(projectDir(home, slug), 'state', 'sched.log');
    const lines = readFileSync(schedPath, 'utf8').trimEnd().split('\n');
    const expectedLine = formatSchedStage({ at: nowIso, worker: 42, rc: expectedRc, finalState: status });
    assert.equal(lines[0], expectedLine, `status=${status} should emit rc=${expectedRc}`);

    const runsPath = join(projectDir(home, slug), 'logs', 'runs.jsonl');
    const parsed = readRunsStages(readFileSync(runsPath, 'utf8'));
    assert.equal(parsed.events[0].worker, 42);
    assert.equal(parsed.events[0].rc, expectedRc);
    assert.equal(parsed.events[0].finalState, status);
  }
});

test('sched.log write failure in recordReceipt never aborts the lane cycle', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lanes-sched-stage-err-'));
  const wt = mkdtempSync(join(tmpdir(), 'rt-wt-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  });

  const slug = 'acme__demo';
  const dir = projectDir(home, slug);
  mkdirSync(dir, { recursive: true });
  // Block state/ directory creation so appendSchedLogEvent fails.
  writeFileSync(join(dir, 'state'), 'not a directory\n');

  const t0 = Date.parse('2026-12-12T17:15:00.000Z');
  const nowIso = new Date(t0).toISOString();
  const issue = { number: 1080, title: 'Survive stage log error', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' };
  const state = makeState(issue, 'local-check', nowIso);

  const result = await runLaneCycle({
    home,
    slug,
    config: makeConfig(),
    state,
    save: async () => {},
    now: () => t0,
    git: makeGit(wt),
    spawn: makeSpawn(() => ({ code: 0, stdout: 'ok\n' })),
    forge: makeForge(issue),
  });

  assert.deepEqual(result, { restart: false });
  assert.equal(state.lanes[0].stage, 'ci-wait');
  assert.equal(state.lanes[0].lastLog, 'waiting for CI');
});

test('runLaneCycle completes normally when home or slug is omitted', async (t) => {
  const wt = mkdtempSync(join(tmpdir(), 'rt-wt-'));
  t.after(() => rmSync(wt, { recursive: true, force: true }));

  const t0 = Date.parse('2026-12-12T17:20:00.000Z');
  const nowIso = new Date(t0).toISOString();
  const issue = { number: 1081, title: 'No home or slug', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' };
  const state = makeState(issue, 'local-check', nowIso);

  const result = await runLaneCycle({
    config: makeConfig(),
    state,
    save: async () => {},
    now: () => t0,
    git: makeGit(wt),
    spawn: makeSpawn(() => ({ code: 0, stdout: 'ok\n' })),
    forge: makeForge(issue),
  });

  assert.deepEqual(result, { restart: false });
  assert.equal(state.lanes[0].stage, 'ci-wait');
});
