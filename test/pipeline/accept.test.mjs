import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  acceptFixJournalId,
  acceptRoundJournalId,
  openActions,
  runRequirementAcceptance,
  suiteJournalId,
} from '../../runtime/completion.ts';
import {
  failureSignature,
  normalizeFailureMessage,
} from '../../runtime/intake.ts';
import { openInbox } from '../../runtime/inbox.ts';

const E2E = 'e2e';
const REQ = 900;
const CHILD = 901;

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
  const workspace = mkdtempSync(join(tmpdir(), 'rt-accept-ws-'));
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

const BASE_FAILURE = [{
  name: 'accept-case',
  message: 'boom in 42ms at /tmp/rt-accept-xy/file.mjs',
}];

function makeForge(state, overrides = {}) {
  const forge = {
    listOpenIssues: async () => [...state.issues.values()].filter((i) => i.open),
    getIssue: async (n) => state.issues.get(n) ?? null,
    addComment: async (n, body) => { state.comments.push({ n, body }); },
    listDefaultBranchCheckRuns: async () => [...state.defaultChecks],
    listChildIssues: async (req) => (
      req === REQ ? state.children.map((c) => ({ number: c, open: state.childOpen.has(c) })) : []
    ),
    closeIssue: async (n) => {
      const issue = state.issues.get(n);
      if (issue) issue.open = false;
    },
    createIssue: async ({ title, body, labels }) => {
      state.nextIssue += 1;
      const issue = { number: state.nextIssue, body, labels: [...labels], open: true };
      state.issues.set(issue.number, issue);
      state.created.push(issue);
      return { number: issue.number };
    },
    addLabels: async (n, labels) => {
      const issue = state.issues.get(n);
      if (!issue) return;
      for (const label of labels) {
        if (!issue.labels.includes(label)) issue.labels.push(label);
      }
    },
    findPullRequestForBranch: async () => null,
    createPullRequest: async () => ({ number: 1 }),
    getPullRequest: async () => null,
    getPullRequestDiff: async () => '',
    listPullRequestFiles: async () => [],
    listCheckRuns: async () => greenChecks(),
    isDefaultBranchGreen: async () => true,
    isPullRequestMerged: async () => false,
    squashMerge: async () => {},
    fileExistsOnDefaultBranch: async () => false,
    defaultBranchContains: async () => true,
    getSquashCommitSha: async () => null,
    prepareRevertBranch: async () => ({ branch: 'rt/revert-deadbeef', headSha: 'abc' }),
    rerunWorkflowRun: async () => {},
    ...overrides,
  };
  return forge;
}

function baseState() {
  return {
    issues: new Map([
      [REQ, { number: REQ, body: 'Requirement root', labels: ['rt:requirement'], open: true }],
      [CHILD, {
        number: CHILD,
        body: `Requirement: #${REQ}\nExpected: ok\nTest: test/pipeline/accept.test.mjs`,
        labels: ['rt:go'],
        open: false,
      }],
    ]),
    children: [CHILD],
    childOpen: new Set(),
    defaultChecks: greenChecks(),
    comments: [],
    created: [],
    nextIssue: 1000,
    suiteRuns: 0,
    suitePlan: ['fail', 'pass'],
    suiteFailures: [BASE_FAILURE],
    killNextSuite: false,
  };
}

function suiteRunner(state) {
  return {
    run: async () => {
      if (state.killNextSuite) {
        throw new Error('kill during suite');
      }
      state.suiteRuns += 1;
      const step = state.suitePlan.shift() ?? 'pass';
      if (step === 'pass') return { exitCode: 0, failures: [] };
      const failures = state.suiteFailures.shift() ?? BASE_FAILURE;
      return { exitCode: 1, failures };
    },
  };
}

function deps(workspace, state, forge) {
  return {
    workspace,
    settings: SETTINGS,
    forge,
    scanSecrets: async () => true,
    requirementIssue: REQ,
    suiteRunner: suiteRunner(state),
  };
}

test('failure signatures ignore volatile message text', () => {
  const a = failureSignature([{ name: 't', message: 'x in 12ms at /tmp/foo/a' }]);
  const b = failureSignature([{ name: 't', message: 'x in 99ms at /tmp/bar/b' }]);
  assert.equal(a, b);
  assert.ok(normalizeFailureMessage('2020-01-01T00:00:00Z slow (40ms) /tmp/x').includes('<tmp>'));
});

test('last child closed: one fail, one fix with rt:go, green suite closes requirement', async (t) => {
  const workspace = pinWorkspace(t);
  const state = baseState();
  state.suitePlan = ['fail', 'fail', 'pass'];
  state.suiteFailures = [BASE_FAILURE, BASE_FAILURE, BASE_FAILURE];
  const forge = makeForge(state);
  const d = deps(workspace, state, forge);

  assert.equal(await runRequirementAcceptance(d), 'fix-filed');
  assert.equal(state.created.length, 1);
  const fix = state.created[0];
  assert.ok(fix.labels.includes('rt:go'));
  assert.match(fix.body, /^Requirement:\s*#900/m);
  assert.match(fix.body, /^Expected:/m);
  assert.match(fix.body, /^Test:\s*test\/pipeline\/accept\.test\.mjs/m);
  const sig = failureSignature(BASE_FAILURE);
  assert.match(fix.body, new RegExp(`^Failure-Signature:\\s*${sig}`, 'm'));
  assert.ok(openActions(workspace).row(acceptFixJournalId(REQ, sig)));

  assert.equal(await runRequirementAcceptance(d), 'fix-filed');
  assert.equal(state.created.length, 1);

  assert.equal(await runRequirementAcceptance(d), 'closed');
  assert.equal(state.issues.get(REQ).open, false);
  assert.equal(state.suiteRuns, 3);
});

test('restart reuses an existing fix issue found on the forge, not only the journal', async (t) => {
  const workspace = pinWorkspace(t);
  const state = baseState();
  const sig = failureSignature(BASE_FAILURE);
  state.nextIssue = 902;
  state.issues.set(902, {
    number: 902,
    open: true,
    labels: ['rt:go'],
    body: [
      `Requirement: #${REQ}`,
      'Expected: ok',
      'Test: test/pipeline/accept.test.mjs',
      `Failure-Signature: ${sig}`,
    ].join('\n'),
  });
  const forge = makeForge(state);
  const d = deps(workspace, state, forge);
  assert.equal(await runRequirementAcceptance(d), 'fix-filed');
  assert.equal(state.created.length, 0);
  assert.equal(openActions(workspace).row(acceptFixJournalId(REQ, sig)).body.issue, 902);
});

test('a third failed round posts one question and files nothing more', async (t) => {
  const workspace = pinWorkspace(t);
  const state = baseState();
  state.suitePlan = ['fail', 'fail', 'fail'];
  state.suiteFailures = [
    [{ name: 'round-1', message: 'fail one' }],
    [{ name: 'round-2', message: 'fail two' }],
    [{ name: 'round-3', message: 'fail three' }],
  ];
  const forge = makeForge(state);
  const d = deps(workspace, state, forge);
  assert.equal(await runRequirementAcceptance(d), 'fix-filed');
  assert.equal(await runRequirementAcceptance(d), 'fix-filed');
  assert.equal(await runRequirementAcceptance(d), 'question');
  assert.equal(state.created.length, 2);
  assert.ok(openInbox(workspace).row(`question:accept:${REQ}`));
  assert.ok(state.issues.get(REQ).labels.includes('rt:ask'));
  assert.equal(await runRequirementAcceptance(d), 'idle');
  assert.equal(state.created.length, 2);
});

test('a spent usage cap posts one question and files nothing more', async (t) => {
  const workspace = pinWorkspace(t);
  const state = baseState();
  state.suitePlan = ['fail'];
  const forge = makeForge(state);
  const d = {
    ...deps(workspace, state, forge),
    usageSpent: () => SETTINGS.limits.usageCap,
  };
  assert.equal(await runRequirementAcceptance(d), 'question');
  assert.equal(state.created.length, 0);
  assert.ok(openInbox(workspace).row(`question:accept:${REQ}`));
});

test('kill during the suite run retries the same round once', async (t) => {
  const workspace = pinWorkspace(t);
  const state = baseState();
  state.killNextSuite = true;
  state.suitePlan = ['fail', 'fail'];
  const forge = makeForge(state);
  const d = deps(workspace, state, forge);
  await assert.rejects(runRequirementAcceptance(d), /kill during suite/);
  assert.ok(openActions(workspace).row(suiteJournalId(REQ, 1)));
  assert.equal(openInbox(workspace).applied(`effect:suite:${REQ}:1`), false);
  state.killNextSuite = false;
  assert.equal(await runRequirementAcceptance(d), 'fix-filed');
  assert.ok(openActions(workspace).row(acceptRoundJournalId(REQ, 1)));
  assert.equal(state.suiteRuns, 1);
});