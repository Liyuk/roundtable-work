import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  mergeGatesPass,
  mergeJournalId,
  openActions,
  runCompletionMerge,
} from '../../runtime/completion.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, reviewJournalId } from '../../runtime/pipeline.ts';

const E2E = 'e2e';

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
    testGlobs: ['test/**', '**/*.test.*', '**/*.spec.*'],
    safetyPaths: ['runtime/completion.ts'],
  },
  upgrade: { follow: false },
};

const ISSUE = 834;
const PARENT = 825;
const BRANCH = issueBranchName(ISSUE);
const HEAD = 'c0ffee00';
const IMPL_RUN = 'impl-run-834';
const REVIEW_RUN = 'review-run-834';

function pinWorkspace(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-tier-ws-'));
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

function primeInbox(workspace, { review = true } = {}) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${ISSUE}`, kind: 'claim', body: { issue: ISSUE } });
  inbox.append({
    id: `implementer:run:${ISSUE}`,
    kind: 'implementer_run',
    body: { issue: ISSUE, runId: IMPL_RUN, head: HEAD },
  });
  if (review) {
    inbox.append({
      id: reviewJournalId(HEAD),
      kind: 'review',
      body: {
        issue: ISSUE,
        branch: BRANCH,
        head: HEAD,
        status: 'ok',
        verdict: 'pass',
        runId: REVIEW_RUN,
        implementerRunId: IMPL_RUN,
      },
    });
  }
}

function makeForge(t, overrides = {}) {
  const state = {
    squashCount: 0,
    merged: false,
    changedFiles: ['docs/design/v2.md'],
    checks: greenChecks(),
    defaultGreen: true,
    baseFiles: new Set(['test/pipeline/tier.test.mjs']),
    comments: [],
    leak: false,
    killOnSquash: false,
    prBody: `Closes #${ISSUE}`,
    draft: false,
    ...overrides.state,
  };

  const pr = () => ({
    number: 9001,
    headSha: HEAD,
    headRef: BRANCH,
    draft: state.draft,
    merged: state.merged,
    body: state.prBody,
  });

  const forge = {
    listOpenIssues: async () => [],
    getIssue: async () => ({ number: ISSUE, body: '', labels: [] }),
    addComment: async (n, body) => { state.comments.push({ n, body }); },
    findPullRequestForBranch: async (branch) => (branch === BRANCH ? { number: 9001, headSha: HEAD } : null),
    createPullRequest: async () => ({ number: 9001 }),
    getPullRequest: async () => pr(),
    listPullRequestFiles: async () => [...state.changedFiles],
    listCheckRuns: async () => [...state.checks],
    isDefaultBranchGreen: async () => state.defaultGreen,
    isPullRequestMerged: async () => state.merged,
    fileExistsOnDefaultBranch: async (path) => state.baseFiles.has(path),
    squashMerge: async () => {
      state.squashCount += 1;
      state.merged = true;
      if (state.killOnSquash) throw new Error('kill during squash');
    },
  };

  return { forge, state };
}

function deps(workspace, forge, scanSecrets) {
  return {
    workspace,
    settings: SETTINGS,
    forge,
    scanSecrets: scanSecrets ?? (async () => true),
  };
}

test('path outside autoPaths refuses merge', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, { state: { changedFiles: ['lib/extra.mjs'] } });
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'approve-first');
  assert.equal(state.squashCount, 0);
});

test('secret scan hit refuses merge', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t);
  const outcome = await runCompletionMerge(
    deps(workspace, forge, async () => false),
    ISSUE,
  );
  assert.equal(outcome, 'refused');
  assert.equal(state.squashCount, 0);
});

test('missing review verdict refuses merge', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace, { review: false });
  const { forge, state } = makeForge(t);
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'refused');
  assert.equal(state.squashCount, 0);
});

test('required checks without the end-to-end name refuse merge', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, {
    state: { checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }] },
  });
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'refused');
  assert.equal(state.squashCount, 0);
});

test('editing an existing test file is approve-first and does not squash', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, {
    state: { changedFiles: ['docs/a.md', 'test/pipeline/tier.test.mjs'] },
  });
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'approve-first');
  assert.equal(state.squashCount, 0);
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0].body, /owner approval/);
  assert.equal(openInbox(workspace).applied(`claim:issue:${ISSUE}`), true);
});

test('auto tier merges once and journals the head', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t);
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'merged');
  assert.equal(state.squashCount, 1);
  const actions = openActions(workspace);
  assert.ok(actions.row(mergeJournalId(HEAD)));
  assert.equal(actions.state(mergeJournalId(HEAD)), 'settled');
});

test('kill during squash leaves squash count at 1 on restart', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, { state: { killOnSquash: true } });
  await assert.rejects(() => runCompletionMerge(deps(workspace, forge), ISSUE), /kill/);
  assert.equal(state.squashCount, 1);
  assert.ok(openActions(workspace).row(mergeJournalId(HEAD)));
  state.killOnSquash = false;
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'merged');
  assert.equal(state.squashCount, 1);
});

test('mergeGatesPass fails closed when any input is unknown', () => {
  const base = {
    issueNumber: ISSUE,
    branch: BRANCH,
    pr: {
      number: 1,
      headSha: HEAD,
      headRef: BRANCH,
      draft: false,
      merged: false,
      body: `Closes #${ISSUE}`,
    },
    changedPaths: ['docs/a.md'],
    checks: greenChecks(),
    defaultGreen: true,
    secretsClean: true,
    reviewRow: {
      id: reviewJournalId(HEAD),
      kind: 'review',
      body: { status: 'ok', verdict: 'pass', runId: REVIEW_RUN },
    },
    implementerId: IMPL_RUN,
    fixerId: null,
    tier: 'auto-silent',
    e2eCheckName: E2E,
  };
  assert.equal(mergeGatesPass(base), true);
  assert.equal(mergeGatesPass({ ...base, secretsClean: false }), false);
  assert.equal(mergeGatesPass({ ...base, tier: 'approve-first' }), false);
});