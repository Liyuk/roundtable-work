import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  defaultBranchPhase,
  mergeJournalId,
  mergeShaJournalId,
  openActions,
  rerunJournalId,
  revertJournalId,
  runCompletionMerge,
  runRedDefaultBranchRevert,
} from '../../runtime/completion.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, reviewJournalId } from '../../runtime/pipeline.ts';
import { poll } from '../../runtime/intake.ts';

const E2E = 'e2e';
const REQ = 825;
const ISSUE = 835;
const BRANCH = issueBranchName(ISSUE);
const MERGE_HEAD = 'aa11bb22cc33dd44ee55ff6677889900aa11bb22';
const MERGE_SHA = 'feedfacefeedfacefeedfacefeedfacefeedface';
const REVERT_HEAD = 'revert00revert00revert00revert00revert00re';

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
    acceptanceRounds: 3,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 8,
    usagePausePercent: 90,
  },
  merge: {
    autoPaths: ['docs/**'],
    testGlobs: ['test/**'],
    safetyPaths: [],
    requiredChecks: ['ci'],
  },
  upgrade: { follow: false },
};

function pinWorkspace(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-revert-ws-'));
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

function cancelledChecks(runId = 'run-cancel-1') {
  return [
    { name: 'ci', status: 'completed', conclusion: 'cancelled', runId },
    { name: E2E, status: 'completed', conclusion: 'cancelled', runId: 'run-cancel-e2e' },
  ];
}

function primeMergeJournal(workspace) {
  const actions = openActions(workspace);
  actions.append({
    id: mergeJournalId(MERGE_HEAD),
    kind: 'merge',
    body: { issue: ISSUE, head: MERGE_HEAD, pull: 7001, tier: 'auto-silent' },
  });
  actions.append({
    id: mergeShaJournalId(MERGE_HEAD),
    kind: 'merge_sha',
    body: { head: MERGE_HEAD, mergeSha: MERGE_SHA, pull: 7001 },
  });
  actions.setState(mergeJournalId(MERGE_HEAD), 'settled');
}

function primeInboxForMerge(workspace) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${ISSUE}`, kind: 'claim', body: { issue: ISSUE } });
  inbox.append({
    id: `implementer:run:${ISSUE}`,
    kind: 'implementer_run',
    body: { issue: ISSUE, runId: 'impl-835', head: MERGE_HEAD },
  });
  inbox.append({
    id: reviewJournalId(MERGE_HEAD),
    kind: 'review',
    body: {
      issue: ISSUE,
      branch: BRANCH,
      head: MERGE_HEAD,
      status: 'ok',
      verdict: 'pass',
      runId: 'review-835',
      implementerRunId: 'impl-835',
    },
  });
}

function makeForge(t, init = {}) {
  const state = {
    defaultGreen: false,
    defaultHead: MERGE_SHA,
    onDefault: new Set([MERGE_SHA]),
    defaultChecks: cancelledChecks(),
    workSquashCount: 0,
    revertSquashCount: 0,
    revertPrOpen: false,
    revertMerged: false,
    revertHead: REVERT_HEAD,
    reruns: [],
    prCreates: 0,
    comments: [],
    ...init,
  };

  const revertBranch = `rt/revert-${MERGE_SHA.slice(0, 7)}`;

  const forge = {
    listOpenIssues: async () => [],
    getIssue: async () => ({ number: ISSUE, body: '', labels: [] }),
    addComment: async (n, body) => { state.comments.push({ n, body }); },
    findPullRequestForBranch: async (branch) => {
      if (branch === BRANCH) {
        return { number: 9002, headSha: MERGE_HEAD };
      }
      if (branch === revertBranch && state.revertPrOpen) {
        return { number: 9100, headSha: state.revertHead };
      }
      return null;
    },
    createPullRequest: async () => {
      state.prCreates += 1;
      state.revertPrOpen = true;
      return { number: 9100 };
    },
    getPullRequest: async (number) => {
      if (number === 9002) {
        return {
          number: 9002,
          headSha: MERGE_HEAD,
          headRef: BRANCH,
          draft: false,
          merged: true,
          body: `Closes #${ISSUE}`,
        };
      }
      if (number === 9100) {
        return {
          number: 9100,
          headSha: state.revertHead,
          headRef: revertBranch,
          draft: false,
          merged: state.revertMerged,
          body: 'Revert PR',
        };
      }
      return null;
    },
    getPullRequestDiff: async () => '+ok',
    listPullRequestFiles: async () => ['docs/design/v2.md'],
    listCheckRuns: async (head) => (
      head === state.revertHead ? greenChecks() : greenChecks()
    ),
    listDefaultBranchCheckRuns: async () => [...state.defaultChecks],
    isDefaultBranchGreen: async () => state.defaultGreen,
    isPullRequestMerged: async (n) => (n === 9100 ? state.revertMerged : true),
    fileExistsOnDefaultBranch: async () => false,
    defaultBranchContains: async (sha) => state.onDefault.has(sha),
    getSquashCommitSha: async () => MERGE_SHA,
    prepareRevertBranch: async () => ({ branch: revertBranch, headSha: state.revertHead }),
    rerunWorkflowRun: async (id) => { state.reruns.push(id); },
    squashMerge: async (number, expectedHead) => {
      if (number === 9002) {
        state.workSquashCount += 1;
        return;
      }
      if (number === 9100) {
        assert.equal(expectedHead, state.revertHead);
        state.revertSquashCount += 1;
        state.revertMerged = true;
        state.defaultGreen = true;
        state.defaultChecks = greenChecks();
        return;
      }
      throw new Error(`unexpected squash ${number}`);
    },
  };

  return { forge, state };
}

function deps(workspace, forge) {
  return {
    workspace,
    settings: SETTINGS,
    forge,
    scanSecrets: async () => true,
    requirementIssue: REQ,
  };
}

test('cancelled-only red reruns once per run id and starts no revert', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t);
  const d = deps(workspace, forge);
  const first = await runRedDefaultBranchRevert(d);
  assert.equal(first, 'reran');
  assert.deepEqual(state.reruns, ['run-cancel-1']);
  assert.ok(openActions(workspace).row(rerunJournalId('run-cancel-1')));
  assert.equal(state.prCreates, 0);
  const second = await runRedDefaultBranchRevert(d);
  assert.equal(second, 'reran');
  assert.equal(state.reruns.length, 2);
  assert.equal(state.prCreates, 0);
  const third = await runRedDefaultBranchRevert(d);
  assert.equal(third, 'pending');
  assert.equal(state.prCreates, 0);
});

test('unattributed red posts one question and reverts nothing', async (t) => {
  const workspace = pinWorkspace(t);
  const { forge, state } = makeForge(t, {
    onDefault: new Set(),
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
  });
  const d = deps(workspace, forge);
  assert.equal(await runRedDefaultBranchRevert(d), 'question');
  assert.equal(state.prCreates, 0);
  assert.ok(openInbox(workspace).row('question:red-default'));
  assert.equal(state.comments.length, 1);
  await runRedDefaultBranchRevert(d);
  assert.equal(state.comments.length, 1);
});

test('red default with a recorded merge opens one revert and squash-merges it', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
  });
  const d = deps(workspace, forge);
  assert.equal(await runRedDefaultBranchRevert(d), 'green');
  assert.equal(state.prCreates, 1);
  const actions = openActions(workspace);
  assert.ok(actions.row(revertJournalId(MERGE_SHA)));
  assert.equal(state.revertSquashCount, 1);
  assert.equal(actions.state(revertJournalId(MERGE_SHA)), 'settled');
  assert.equal(await runRedDefaultBranchRevert(d), 'green');
});

test('restart reuses the revert pull request and does not open a second one', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
    revertPrOpen: true,
  });
  const actions = openActions(workspace);
  actions.append({
    id: revertJournalId(MERGE_SHA),
    kind: 'revert',
    body: { mergeSha: MERGE_SHA, mergeHead: MERGE_HEAD, issue: ISSUE, pull: 9100 },
  });
  const d = deps(workspace, forge);
  await runRedDefaultBranchRevert(d);
  assert.equal(state.prCreates, 0);
  assert.equal(state.revertSquashCount, 1);
});

test('pending default-branch checks do not start a revert', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'in_progress', conclusion: null },
      { name: E2E, status: 'queued', conclusion: null },
    ],
  });
  assert.equal(defaultBranchPhase(state.defaultChecks, ['ci', E2E]), 'pending');
  assert.equal(await runRedDefaultBranchRevert(deps(workspace, forge)), 'pending');
  assert.equal(state.prCreates, 0);
});

test('after a settled revert while still red, one question and no further revert', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const actions = openActions(workspace);
  const revId = revertJournalId(MERGE_SHA);
  actions.append({
    id: revId,
    kind: 'revert',
    body: { mergeSha: MERGE_SHA, mergeHead: MERGE_HEAD, issue: ISSUE, pull: 9100 },
  });
  actions.setState(revId, 'settled');
  const { forge, state } = makeForge(t, {
    revertPrOpen: true,
    revertMerged: true,
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
  });
  const d = deps(workspace, forge);
  assert.equal(await runRedDefaultBranchRevert(d), 'question');
  assert.equal(state.prCreates, 0);
  assert.ok(openInbox(workspace).row('question:red-default-after-revert'));
  await runRedDefaultBranchRevert(d);
  assert.equal(state.prCreates, 0);
  assert.equal(state.comments.filter((c) => c.body.includes('still red')).length, 1);
});

test('while the default branch is red, completion merge and new claims refuse', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  primeInboxForMerge(workspace);
  const { forge, state } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
  });
  const d = deps(workspace, forge);
  assert.equal(await runCompletionMerge(d, ISSUE), 'refused');
  assert.equal(state.workSquashCount, 0);
  const claimIssue = { value: null };
  await poll({
    workspace,
    settings: SETTINGS,
    forge,
    usagePaused: { value: false },
    claimIssue,
  });
  assert.equal(claimIssue.value, null);
  assert.equal(
    openInbox(workspace).rows().filter((row) => row.kind === 'claim' && row.id.startsWith('claim:issue:')).length,
    1,
  );
});

test('pending default branch does not block new claims', async (t) => {
  const workspace = pinWorkspace(t);
  const { forge } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'in_progress', conclusion: null },
      { name: E2E, status: 'queued', conclusion: null },
    ],
  });
  forge.listOpenIssues = async () => [
    {
      number: 52,
      body: `Requirement: #${REQ}\nExpected: exit 0\nTest: test/pipeline/revert.test.mjs`,
      labels: ['rt:go'],
    },
    { number: REQ, body: 'root', labels: ['rt:requirement'] },
  ];
  forge.getIssue = async (n) => (
    n === REQ
      ? { number: REQ, body: 'root', labels: ['rt:requirement'] }
      : { number: 52, body: '', labels: ['rt:go'] }
  );
  const claimIssue = { value: null };
  await poll({
    workspace,
    settings: SETTINGS,
    forge,
    usagePaused: { value: false },
    claimIssue,
  });
  assert.equal(claimIssue.value, 52);
});