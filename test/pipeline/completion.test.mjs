import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  openActions,
  redIncidentId,
  revertJournalId,
  runCompletionMerge,
  runRedDefaultBranchRevert,
  runRequirementAcceptance,
} from '../../runtime/completion.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, reviewJournalId } from '../../runtime/pipeline.ts';

const E2E = 'e2e';
const REQ = 1173;
const ISSUE = 1174;
const HEAD = '1111111111111111111111111111111111111111';
const MERGE_SHA = '2222222222222222222222222222222222222222';

const SETTINGS = {
  version: 1,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: E2E },
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  limits: {
    usageCap: 100000,
    acceptanceRounds: 1,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 8,
    usagePausePercent: 90,
  },
  merge: {
    autoPaths: ['docs/**', 'runtime/status.ts', 'test/**'],
    testGlobs: ['test/**'],
    safetyPaths: ['runtime/completion.ts'],
    requiredChecks: ['ci'],
  },
  upgrade: { follow: false },
};

function pinWorkspace(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'ss-completion-ws-'));
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(SETTINGS));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return workspace;
}

function greenChecks() {
  return [
    { name: 'ci', status: 'completed', conclusion: 'success' },
    { name: E2E, status: 'completed', conclusion: 'success' },
  ];
}

function redChecks() {
  return [
    { name: 'ci', status: 'completed', conclusion: 'failure' },
    { name: E2E, status: 'completed', conclusion: 'success' },
  ];
}

function makeForge(state, overrides = {}) {
  return {
    listOpenIssues: async () => [],
    getIssue: async (n) => (
      n === REQ ? { number: REQ, body: '', labels: ['ss:requirement'], open: true } : null
    ),
    addComment: async (issue, body) => {
      state.comments.push({ issue, body });
    },
    listDefaultBranchCheckRuns: async () => [...state.defaultChecks],
    listChildIssues: async () => [{ number: ISSUE, open: false }],
    closeIssue: async () => {},
    createIssue: async () => ({ number: 9999 }),
    addLabels: async (issue, labels) => {
      state.labels.push({ issue, labels: [...labels] });
    },
    findPullRequestForBranch: async () => ({
      number: 55,
      headSha: HEAD,
      headRef: issueBranchName(ISSUE),
      baseRef: 'main',
      state: 'open',
      draft: false,
      merged: false,
      mergeable: true,
      body: `Closes #${ISSUE}`,
    }),
    createPullRequest: async () => ({ number: 56 }),
    getPullRequest: async () => ({
      number: 55,
      headSha: HEAD,
      headRef: issueBranchName(ISSUE),
      baseRef: 'main',
      state: 'open',
      draft: false,
      merged: false,
      mergeable: true,
      body: `Closes #${ISSUE}`,
    }),
    listPullRequestFiles: async () => [...state.prFiles],
    listCheckRuns: async () => greenChecks(),
    isDefaultBranchGreen: async () => true,
    getPullRequestDiff: async () => 'diff --git a/x b/x\n',
    squashMerge: async () => {
      state.squashed += 1;
    },
    isPullRequestMerged: async () => false,
    getSquashCommitSha: async () => MERGE_SHA,
    commitExistsOnDefaultBranch: async () => false,
    fileExistsOnDefaultBranch: async () => true,
    rerunWorkflowRun: async () => {},
    ...overrides,
  };
}

function primePrInbox(workspace) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${ISSUE}`, kind: 'claim', body: { issue: ISSUE } });
  inbox.append({
    id: `implementer:run:${ISSUE}`,
    kind: 'implementer_run',
    body: { issue: ISSUE, runId: 'imp-1' },
  });
  inbox.append({
    id: reviewJournalId(HEAD),
    kind: 'review',
    body: { head: HEAD, status: 'ok', verdict: 'pass', runId: 'rev-1', cards: [] },
  });
}

test('SoloSteward: prefix on unattributed red default branch question', async (t) => {
  const workspace = pinWorkspace(t);
  const state = { comments: [], labels: [], defaultChecks: redChecks(), prFiles: [], squashed: 0 };

  const outcome = await runRedDefaultBranchRevert({
    workspace,
    settings: SETTINGS,
    forge: makeForge(state),
    scanSecrets: async () => true,
    requirementIssue: REQ,
  });

  assert.equal(outcome, 'question');
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].issue, REQ);
  assert.equal(
    state.comments[0].body,
    'SoloSteward: the default branch is red and no squash commit recorded by this process is on the branch. Owner input is required.',
  );
  assert.equal(state.comments[0].body.startsWith('Roundtable:'), false);
});

test('SoloSteward: prefix on unhealed revert question', async (t) => {
  const workspace = pinWorkspace(t);
  const actions = openActions(workspace);
  actions.append({ id: redIncidentId(MERGE_SHA), kind: 'red_incident', body: { mergeSha: MERGE_SHA } });
  actions.append({ id: revertJournalId(MERGE_SHA), kind: 'revert', body: { mergeSha: MERGE_SHA } });
  actions.setState(revertJournalId(MERGE_SHA), 'settled');

  const state = { comments: [], labels: [], defaultChecks: redChecks(), prFiles: [], squashed: 0 };
  const outcome = await runRedDefaultBranchRevert({
    workspace,
    settings: SETTINGS,
    forge: makeForge(state),
    scanSecrets: async () => true,
    requirementIssue: REQ,
  });

  assert.equal(outcome, 'question');
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].issue, REQ);
  assert.equal(
    state.comments[0].body,
    'SoloSteward: the revert pull request merged but the default branch is still red. No further reverts will run until owner input.',
  );
  assert.equal(state.comments[0].body.startsWith('Roundtable:'), false);
});

test('SoloSteward: prefix on approve-first comment and actionsPath stays .roundtable/state/actions.jsonl', async (t) => {
  const workspace = pinWorkspace(t);
  primePrInbox(workspace);
  const state = {
    comments: [],
    labels: [],
    defaultChecks: greenChecks(),
    prFiles: ['runtime/completion.ts', 'test/pipeline/completion.test.mjs'],
    squashed: 0,
  };

  const outcome = await runCompletionMerge(
    {
      workspace,
      settings: SETTINGS,
      forge: makeForge(state),
      scanSecrets: async () => true,
      requirementIssue: REQ,
    },
    ISSUE,
  );

  assert.equal(outcome, 'approve-first');
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].issue, ISSUE);
  assert.equal(
    state.comments[0].body,
    'SoloSteward: this change needs owner approval before merge. The claim slot is released for the next issue.',
  );
  assert.equal(state.comments[0].body.startsWith('Roundtable:'), false);
  assert.equal(existsSync(join(workspace, '.roundtable', 'state', 'actions.jsonl')), true);
});

test('SoloSteward: prefix on auto-notify merge-completed notice', async (t) => {
  const workspace = pinWorkspace(t);
  primePrInbox(workspace);
  const notices = [];
  const state = {
    comments: [],
    labels: [],
    defaultChecks: greenChecks(),
    prFiles: ['runtime/status.ts', 'test/pipeline/status.test.mjs'],
    squashed: 0,
  };

  const outcome = await runCompletionMerge(
    {
      workspace,
      settings: SETTINGS,
      forge: makeForge(state, { fileExistsOnDefaultBranch: async () => false }),
      scanSecrets: async () => true,
      requirementIssue: REQ,
      enqueueNotice: async (issue, body) => {
        notices.push({ issue, body });
      },
    },
    ISSUE,
  );

  assert.equal(outcome, 'merged');
  assert.equal(state.squashed, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].issue, ISSUE);
  assert.equal(notices[0].body, 'SoloSteward: merge completed; pending owner confirmation.');
  assert.equal(notices[0].body.startsWith('Roundtable:'), false);
});

test('SoloSteward: prefix on acceptance cap question', async (t) => {
  const workspace = pinWorkspace(t);
  const state = { comments: [], labels: [], defaultChecks: greenChecks(), prFiles: [], squashed: 0 };

  const outcome = await runRequirementAcceptance({
    workspace,
    settings: {
      ...SETTINGS,
      limits: { ...SETTINGS.limits, acceptanceRounds: 0 },
    },
    forge: makeForge(state),
    scanSecrets: async () => true,
    requirementIssue: REQ,
    suiteRunner: {
      run: async () => ({
        exitCode: 1,
        failures: [{ name: 'accept-case', message: 'failed' }],
      }),
    },
  });

  assert.equal(outcome, 'question');
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].issue, REQ);
  assert.equal(
    state.comments[0].body,
    'SoloSteward: requirement acceptance exhausted its round or usage budget. Owner input is required.',
  );
  assert.equal(state.comments[0].body.startsWith('Roundtable:'), false);
});
