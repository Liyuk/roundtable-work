import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';

function makeConfig() {
  const config = defaultProjectConfig();
  config.checkCommand = '';
  config.lanes = 1;
  config.maxFixRounds = 2;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

function makeSpawn(recorded) {
  return (command, args, options = {}) => {
    recorded.push({ command, args, cwd: options.cwd });
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on() {} },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      handle.onOut?.(Buffer.from(''));
      handle.onClose?.(0, null);
    });
    return handle;
  };
}

function setupLocalCheckCase(t, changedFiles) {
  const root = mkdtempSync(join(tmpdir(), 'rt-local-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const state = emptyState(1);
  const config = makeConfig();
  const issue = {
    number: 1004,
    title: 'Skip deleted test files in localCheck',
    body: 'Update localCheck.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-10T00:00:00.000Z',
  };

  state.lanes[0] = {
    ...state.lanes[0],
    issue: 1004,
    title: issue.title,
    stage: 'local-check',
    fixRound: 0,
    failedRounds: 0,
    startedAt: '2026-12-10T00:00:00.000Z',
    pr: null,
    head: null,
    reviewedHead: null,
  };

  let openedPull = false;
  const forge = {
    async listIssues() { return [issue]; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async findPull() {
      if (!openedPull) return null;
      return { number: 1005, branch: 'rt/1004', headSha: 'sha-head-1', merged: false, body: 'Closes #1004\n' };
    },
    async openPull() {
      openedPull = true;
      return { number: 1005 };
    },
    async checks() {
      return [{ name: 'ci', status: 'queued', conclusion: null, runId: 'run-1' }];
    },
    async failedLog() { return ''; },
    async merge() { throw new Error('unexpected merge'); },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };

  const git = {
    async ensureWorktree() { return root; },
    async head() { return 'sha-head-1'; },
    async ahead() { return true; },
    async changedFiles() { return changedFiles; },
    async commitAll() { throw new Error('unexpected commitAll'); },
    async diff() { return 'diff --git a/runtime/lanes.ts b/runtime/lanes.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'sha-head-1' }; },
  };

  return { root, state, config, forge, git };
}

test('localCheck skips deleted test paths and runs only existing test files', async (t) => {
  const { root, state, config, forge, git } = setupLocalCheckCase(t, [
    'runtime/lanes.ts',
    'test/deleted.test.mjs',
    'test/pipeline/existing.test.mjs',
  ]);
  mkdirSync(join(root, 'test', 'pipeline'), { recursive: true });
  writeFileSync(join(root, 'test', 'pipeline', 'existing.test.mjs'), 'export {};\n');

  const spawns = [];
  await runLaneCycle({
    config,
    forge,
    git,
    spawn: makeSpawn(spawns),
    execPath: 'fake-node',
    state,
    save: async () => {},
  });

  assert.deepEqual(
    spawns.map((entry) => [entry.command, entry.args]),
    [['fake-node', ['--test', 'test/pipeline/existing.test.mjs']]],
  );
  assert.equal(state.lanes[0].fixRound, 0);
  assert.equal(state.lanes[0].stage, 'ci-wait');
  assert.equal(state.lanes[0].pr, 1005);
});

test('localCheck skips node --test when all changed test files are deleted', async (t) => {
  const { state, config, forge, git } = setupLocalCheckCase(t, [
    'runtime/lanes.ts',
    'test/deleted-one.test.mjs',
    'test/pipeline/deleted-two.test.mjs',
  ]);

  const spawns = [];
  await runLaneCycle({
    config,
    forge,
    git,
    spawn: makeSpawn(spawns),
    execPath: 'fake-node',
    state,
    save: async () => {},
  });

  assert.deepEqual(spawns, []);
  assert.equal(state.lanes[0].fixRound, 0);
  assert.equal(state.lanes[0].stage, 'ci-wait');
  assert.equal(state.lanes[0].pr, 1005);
});
