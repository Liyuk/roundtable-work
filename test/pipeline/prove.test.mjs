/**
 * D12 scratch proof: Discussion-derived queue through D11 plus D7/D9 kill drills.
 * grok usage JSON: grok 2.0.13 uses { usedPercent, plan: string }; legacy tests use nested plan.weeklyLimit.percent.
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  mergeJournalId,
  mergeShaJournalId,
  openActions,
  runCompletionMerge,
  runRequirementAcceptance,
  runRedDefaultBranchRevert,
} from '../../runtime/completion.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { poll } from '../../runtime/intake.ts';
import {
  issueBranchName,
  parseWeeklyUsagePercent,
  readWeeklyUsagePercent,
  runImplementerPullRequest,
} from '../../runtime/pipeline.ts';

const E2E = 'e2e';
const REQ = 2000;
const CHILDREN = [2001, 2002, 2003, 2004];
const D7_CHILD = 2002;
const D9_CHILD = 2003;
const APPROVE_CHILD = 2004;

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
    autoPaths: ['docs/**', 'scratch/**'],
    testGlobs: ['test/**'],
    safetyPaths: [],
    requiredChecks: ['ci'],
  },
  upgrade: { follow: false },
};

function childBody(n) {
  return [
    `Requirement: #${REQ}`,
    'Expected: green prove fixture',
    'Test: test/pipeline/prove.test.mjs',
    '',
    `Child issue ${n}`,
  ].join('\n');
}

function greenChecks() {
  return [
    { name: 'ci', status: 'completed', conclusion: 'success' },
    { name: E2E, status: 'completed', conclusion: 'success' },
  ];
}

function headFor(issue) {
  return `${issue}`.padStart(8, '0').slice(-8).repeat(5);
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-prove-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-prove-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-prove-grok-'));
  const grokPath = join(grokBin, 'grok');
  writeFileSync(grokPath, '#!/bin/sh\nexit 0\n');
  chmodSync(grokPath, 0o755);
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(SETTINGS));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

function createWorld() {
  const issues = new Map([
    [REQ, { number: REQ, body: 'Requirement root\nTest: test/pipeline/prove.test.mjs', labels: ['rt:requirement'], open: true }],
  ]);
  for (const n of CHILDREN) {
    issues.set(n, { number: n, body: childBody(n), labels: ['rt:go'], open: true });
  }

  const state = {
    issues,
    prs: new Map(),
    prSeq: 6000,
    defaultChecks: greenChecks(),
    defaultGreen: true,
    baseFiles: new Set(['test/pipeline/prove.test.mjs']),
    onDefault: new Set(),
    squashCount: 0,
    squashHeads: [],
    killPush: false,
    killPr: false,
    killSquash: false,
    suitePlan: ['fail', 'pass'],
    suiteRuns: 0,
    suiteFailures: [[{ name: 'prove-suite', message: 'fail in 12ms at /tmp/x/a.mjs' }]],
    created: [],
    nextIssue: 3000,
    usageJson: JSON.stringify({ plan: { weeklyLimit: { percent: 12 } } }),
    usageSpawnCalls: [],
    roleRuns: 0,
    pushes: 0,
    filesFor: (issue) => {
      if (issue === D9_CHILD) return ['scratch/notify.mjs'];
      if (issue === APPROVE_CHILD) return ['vendor/outside.mjs'];
      return [`docs/child-${issue}.md`];
    },
  };

  const forge = {
    listOpenIssues: async () => [...state.issues.values()].filter((i) => i.open),
    getIssue: async (n) => state.issues.get(n) ?? null,
    addComment: async () => {},
    listDefaultBranchCheckRuns: async () => [...state.defaultChecks],
    listChildIssues: async (req) => (
      req === REQ
        ? CHILDREN.map((c) => ({ number: c, open: state.issues.get(c).open }))
        : []
    ),
    closeIssue: async (n) => {
      const hit = state.issues.get(n);
      if (hit) hit.open = false;
    },
    createIssue: async ({ title, body, labels }) => {
      state.nextIssue += 1;
      const issue = { number: state.nextIssue, body, labels: [...labels], open: true, title };
      state.issues.set(issue.number, issue);
      state.created.push(issue);
      return { number: issue.number };
    },
    addLabels: async (n, labels) => {
      const issue = state.issues.get(n);
      for (const label of labels) {
        if (!issue.labels.includes(label)) issue.labels.push(label);
      }
    },
    findPullRequestForBranch: async (branch) => {
      for (const pr of state.prs.values()) {
        if (pr.branch === branch) return { number: pr.number, headSha: pr.headSha };
      }
      return null;
    },
    createPullRequest: async ({ branch, title, body }) => {
      if (state.killPr && branch === issueBranchName(D7_CHILD)) {
        state.killPr = false;
        throw new Error('kill before pull request');
      }
      const existing = await forge.findPullRequestForBranch(branch);
      if (existing) return existing;
      state.prSeq += 1;
      const issue = Number(branch.split('/')[1]);
      const pr = {
        number: state.prSeq,
        branch,
        title,
        body,
        headSha: headFor(issue),
        merged: false,
        draft: false,
        files: state.filesFor(issue),
      };
      state.prs.set(pr.number, pr);
      return { number: pr.number, headSha: pr.headSha };
    },
    getPullRequest: async (n) => {
      const pr = state.prs.get(n);
      if (!pr) return null;
      return {
        number: pr.number,
        headSha: pr.headSha,
        headRef: pr.branch,
        draft: pr.draft,
        merged: pr.merged,
        body: pr.body,
      };
    },
    getPullRequestDiff: async () => '+safe',
    listPullRequestFiles: async (n) => state.prs.get(n)?.files ?? [],
    listCheckRuns: async () => greenChecks(),
    isDefaultBranchGreen: async () => state.defaultGreen,
    isPullRequestMerged: async (n) => state.prs.get(n)?.merged ?? false,
    squashMerge: async (n, expectedHead) => {
      const pr = state.prs.get(n);
      if (!pr || pr.headSha !== expectedHead) return;
      const issue = Number(pr.branch.split('/')[1]);
      state.squashCount += 1;
      state.squashHeads.push(expectedHead);
      pr.merged = true;
      const issueRow = state.issues.get(issue);
      if (issueRow) issueRow.open = false;
      if (state.killSquash && issue === D9_CHILD) {
        state.killSquash = false;
        throw new Error('kill during squash');
      }
      const sha = `merge-sha-${issue}`;
      state.onDefault.add(sha);
    },
    fileExistsOnDefaultBranch: async (p) => state.baseFiles.has(p),
    defaultBranchContains: async (sha) => state.onDefault.has(sha),
    getSquashCommitSha: async (n) => {
      const pr = state.prs.get(n);
      const issue = pr ? Number(pr.branch.split('/')[1]) : 0;
      return `merge-sha-${issue}`;
    },
    prepareRevertBranch: async (mergeSha) => ({
      branch: `rt/revert-${mergeSha.slice(0, 7)}`,
      headSha: 'revert-head',
    }),
    rerunWorkflowRun: async () => {},
  };

  const git = {
    ensureWorktree: async (issueNumber) => {
      const wt = join('wt', String(issueNumber));
      mkdirSync(wt, { recursive: true });
      return wt;
    },
    checkoutHead: async () => {},
    pushBranch: async (branch) => {
      if (state.killPush && branch === issueBranchName(D7_CHILD)) {
        state.killPush = false;
        throw new Error('kill after push');
      }
      state.pushes += 1;
    },
  };

  const spawn = (command, args, options) => {
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: () => {} },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() {},
    };
    queueMicrotask(() => {
      const isUsage = args[0] === 'usage';
      const modeAt = args.indexOf('--permission-mode');
      const isReviewer = modeAt >= 0 && args[modeAt + 1] === 'auto';
      if (isUsage) {
        state.usageSpawnCalls.push({ command, args, cwd: options?.cwd });
        stdoutListeners.forEach((fn) => fn(Buffer.from(state.usageJson)));
        for (const fn of listeners.close) fn(0, null);
        return;
      }
      state.roleRuns += 1;
      const issueMatch = args.find((a, i) => args[i - 1] === '--cwd');
      const issueNumber = issueMatch ? Number(String(issueMatch).split(/[/\\]/).pop()) : 0;
      const implRun = `impl-run-${issueNumber}`;
      const reviewRun = `review-run-${issueNumber}`;
      const payload = isReviewer
        ? {
          runId: reviewRun,
          status: 'ok',
          verdict: 'pass',
          head: headFor(issueNumber),
          artifacts: [],
          evidence: [],
          usage: { input: 1, output: 1, parseOk: true },
        }
        : {
          runId: implRun,
          status: 'ok',
          verdict: null,
          head: headFor(issueNumber),
          artifacts: [],
          evidence: [],
          usage: { input: 1, output: 1, parseOk: true },
        };
      stdoutListeners.forEach((fn) => fn(Buffer.from(JSON.stringify(payload))));
      for (const fn of listeners.close) fn(0, null);
    });
    return child;
  };

  return { state, forge, git, spawn };
}

function runCtx(layout, world) {
  return {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: SETTINGS,
    pathEntries: layout.pathEntries,
    forge: world.forge,
    git: world.git,
    spawn: world.spawn,
    usageSpawn: world.spawn,
    native: { run: async () => { throw new Error('native must not run'); } },
    parentEnv: { PATH: layout.pathEntries[0], SAFE: 'ok', GH_TOKEN: 'no' },
    usagePaused: { value: false },
    claimIssue: { value: null },
  };
}

function completionDeps(layout, world) {
  return {
    workspace: layout.workspace,
    settings: SETTINGS,
    forge: world.forge,
    scanSecrets: async () => true,
    requirementIssue: REQ,
    suiteRunner: {
      run: async () => {
        world.state.suiteRuns += 1;
        const step = world.state.suitePlan.shift() ?? 'pass';
        if (step === 'pass') return { exitCode: 0, failures: [] };
        return {
          exitCode: 1,
          failures: world.state.suiteFailures.shift() ?? [{ name: 'prove-suite', message: 'fail' }],
        };
      },
    },
  };
}

async function claimNext(layout, world) {
  const ctx = runCtx(layout, world);
  ctx.claimIssue = { value: null };
  await poll(ctx);
  return ctx.claimIssue.value;
}

async function driveIssue(layout, world, issueNumber) {
  const ctx = runCtx(layout, world);
  await runImplementerPullRequest(ctx, issueNumber);
  const outcome = await runCompletionMerge(completionDeps(layout, world), issueNumber);
  if (issueNumber === APPROVE_CHILD) {
    assert.equal(outcome, 'approve-first');
    const branch = issueBranchName(issueNumber);
    const prRef = await world.forge.findPullRequestForBranch(branch);
    const pr = await world.forge.getPullRequest(prRef.number);
    await world.forge.squashMerge(pr.number, pr.headSha);
    return 'approve-first';
  }
  assert.equal(outcome, 'merged');
  return outcome;
}

test('grok usage spawn uses the workspace as cwd and raw plan JSON', async (t) => {
  const layout = pinLayout(t);
  const world = createWorld();
  world.state.usageJson = JSON.stringify({ plan: { weeklyLimit: { percent: 44 } } });
  assert.equal(parseWeeklyUsagePercent(JSON.parse(world.state.usageJson)), 44);
  const percent = await readWeeklyUsagePercent(runCtx(layout, world));
  assert.equal(percent, 44);
  assert.equal(world.state.usageSpawnCalls.length, 1);
  assert.deepEqual(world.state.usageSpawnCalls[0].args, ['usage', '--json']);
  assert.equal(world.state.usageSpawnCalls[0].cwd, layout.workspace);
});

test('D12 scratch proof: queue through acceptance with D7 and D9 kill drills', async (t) => {
  const layout = pinLayout(t);
  const world = createWorld();
  const { state } = world;
  const workspace = layout.workspace;

  let claimed = await claimNext(layout, world);
  assert.equal(claimed, CHILDREN[0]);
  await driveIssue(layout, world, claimed);

  state.killPush = true;
  claimed = await claimNext(layout, world);
  assert.equal(claimed, D7_CHILD);
  await assert.rejects(
    () => runImplementerPullRequest(runCtx(layout, world), D7_CHILD),
    /kill after push/,
  );
  const inbox = openInbox(workspace);
  assert.equal(inbox.applied(`push:${issueBranchName(D7_CHILD)}`), false);
  const runsBeforeD7Resume = state.roleRuns;
  await runImplementerPullRequest(runCtx(layout, world), D7_CHILD);
  const prsAfterD7 = [...state.prs.values()].filter((p) => p.branch === issueBranchName(D7_CHILD));
  assert.equal(prsAfterD7.length, 1);
  assert.equal(state.roleRuns - runsBeforeD7Resume, 1, 'model must not rerun after push kill');
  await runCompletionMerge(completionDeps(layout, world), D7_CHILD);
  assert.equal(state.issues.get(D7_CHILD).open, false);

  state.killSquash = true;
  claimed = await claimNext(layout, world);
  assert.equal(claimed, D9_CHILD);
  await runImplementerPullRequest(runCtx(layout, world), D9_CHILD);
  const squashesBeforeD9Kill = state.squashCount;
  await assert.rejects(
    () => runCompletionMerge(completionDeps(layout, world), D9_CHILD),
    /kill during squash/,
  );
  assert.equal(state.squashCount - squashesBeforeD9Kill, 1);
  assert.ok(openActions(workspace).row(mergeJournalId(headFor(D9_CHILD))));
  await runCompletionMerge(completionDeps(layout, world), D9_CHILD);
  assert.equal(state.squashCount - squashesBeforeD9Kill, 1);

  const mergeRow = openActions(workspace).row(mergeJournalId(headFor(D9_CHILD)));
  assert.equal(mergeRow.body.tier, 'auto-notify');
  assert.equal(openActions(workspace).state(mergeJournalId(headFor(D9_CHILD))), 'executed_pending_confirmation');

  claimed = await claimNext(layout, world);
  assert.equal(claimed, APPROVE_CHILD);
  await driveIssue(layout, world, APPROVE_CHILD);

  for (const n of CHILDREN) {
    assert.equal(state.issues.get(n).open, false, `child ${n} should be closed`);
  }

  const acceptance = completionDeps(layout, world);
  assert.equal(await runRequirementAcceptance(acceptance), 'fix-filed');
  assert.equal(state.created.length, 1);
  assert.ok(state.created[0].labels.includes('rt:go'));
  state.created[0].open = false;
  assert.equal(await runRequirementAcceptance(acceptance), 'closed');
  assert.equal(state.issues.get(REQ).open, false);
  assert.equal(state.suiteRuns, 2);

  assert.equal(await runRedDefaultBranchRevert(acceptance), 'green');

  const actions = openActions(workspace);
  const settledSha = `merge-sha-${D7_CHILD}`;
  actions.append({
    id: mergeShaJournalId(headFor(D7_CHILD)),
    kind: 'merge_sha',
    body: { head: headFor(D7_CHILD), mergeSha: settledSha, pull: 6001 },
  });
  actions.append({
    id: `revert:${settledSha}`,
    kind: 'revert',
    body: { mergeSha: settledSha, mergeHead: headFor(D7_CHILD), issue: D7_CHILD, pull: 9101 },
  });
  actions.setState(`revert:${settledSha}`, 'settled');
  state.onDefault = new Set([settledSha]);
  state.defaultChecks = [
    { name: 'ci', status: 'completed', conclusion: 'failure' },
    { name: E2E, status: 'completed', conclusion: 'failure' },
  ];
  state.defaultGreen = false;
  assert.equal(await runRedDefaultBranchRevert(acceptance), 'question');
  assert.equal(
    [...state.prs.values()].filter((p) => String(p.title ?? '').includes('Revert')).length,
    0,
  );

});