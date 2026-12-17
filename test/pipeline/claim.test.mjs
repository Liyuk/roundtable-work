import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { isAdmittedChild, poll } from '../../runtime/intake.ts';
import {
  parseWeeklyUsagePercent,
  runLoop,
  usagePauseJournalId,
  weeklyUsagePauseWindowKey,
} from '../../runtime/pipeline.ts';

const SETTINGS = {
  version: 1,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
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
  merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['check'] },
  upgrade: { follow: false },
};

function admittedBody(issueNumber, parentNumber) {
  return `Requirement: #${parentNumber}\nExpected: exit 0\nTest: test/pipeline/claim.test.mjs\n\nChild ${issueNumber}`;
}

function makeForge(initial) {
  const state = { issues: new Map(initial.map((i) => [i.number, { ...i, labels: [...i.labels] }])), comments: [], roleRuns: 0 };
  return {
    state,
    client: {
      listOpenIssues: async () => [...state.issues.values()],
      getIssue: async (n) => state.issues.get(n) ?? null,
      addComment: async (n, body) => { state.comments.push({ number: n, body }); },
    },
    native: { run: async () => { state.roleRuns += 1; throw new Error('D6 must not start a role'); } },
  };
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-claim-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-claim-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'solosteward');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-grok-'));
  const grok = join(grokBin, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(SETTINGS));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

async function cycle(layout, forge, {
  usagePercent = 10,
  polled,
  claimIssue,
  usagePauseWindowKey,
} = {}) {
  const polledHook = polled ?? { value: false };
  await runLoop({
    ...layout,
    settings: SETTINGS,
    forge: forge.client,
    polled: polledHook,
    claimIssue,
    usagePercent: async () => usagePercent,
    usagePauseWindowKey,
    native: forge.native,
  });
  return polledHook;
}

test('a body missing Test: is refused with one comment', async (t) => {
  const layout = pinLayout(t);
  const forge = makeForge([
    { number: 10, body: 'Requirement: #9\nExpected: ok\nNo test path here', labels: ['rt:go'] },
    { number: 9, body: 'Requirement root', labels: ['rt:requirement'] },
  ]);
  const polled = await cycle(layout, forge, { usagePercent: 0 });
  assert.equal(polled.value, true);
  assert.equal(forge.state.comments.length, 1);
  assert.match(forge.state.comments[0].body, /^SoloSteward refused this issue:/);
  assert.match(forge.state.comments[0].body, /Test:/);
  assert.equal(forge.state.roleRuns, 0);
  assert.ok(openInbox(layout.workspace).row('refuse:issue:10:missing-test'));
  await cycle(layout, forge, { usagePercent: 0 });
  assert.equal(forge.state.comments.length, 1);
});

test('an empty queue polls once and starts no role', async (t) => {
  const layout = pinLayout(t);
  const forge = makeForge([]);
  const claimIssue = { value: null };
  const polled = await cycle(layout, forge, { claimIssue });
  assert.equal(polled.value, true);
  assert.equal(forge.state.roleRuns, 0);
  assert.equal(claimIssue.value, null);
});

test('usage pause keys reset windows and dedupes within a window', async (t) => {
  assert.equal(
    weeklyUsagePauseWindowKey({ plan: { weeklyLimit: { resetAt: '2026-01-07' } } }),
    '2026-01-07',
  );
  const layout = pinLayout(t);
  const forge = makeForge([]);
  const winA = '2026-01-07';
  const winB = '2026-12-08';
  const loopBase = {
    ...layout,
    settings: structuredClone(SETTINGS),
    forge: forge.client,
    native: forge.native,
  };
  const runPaused = (usagePercent, usagePauseWindowKey) => runLoop({
    ...loopBase,
    usagePercent: async () => usagePercent,
    usagePauseWindowKey,
  });
  await runPaused(92, winA);
  assert.ok(openInbox(layout.workspace).row(usagePauseJournalId(winA)));
  await runPaused(93, winA);
  assert.equal(
    openInbox(layout.workspace).rows().filter((row) => row.kind === 'usage_pause').length,
    1,
  );
  await runPaused(94, winB);
  assert.equal(
    openInbox(layout.workspace).rows().filter((row) => row.kind === 'usage_pause').length,
    2,
  );
});

test('usage at/above the pause point or missing claims nothing and starts no role', async (t) => {
  assert.equal(parseWeeklyUsagePercent({ plan: { weeklyLimit: { percent: 42 } } }), 42);
  assert.equal(parseWeeklyUsagePercent({}), null);
  for (const usagePercent of [90, null]) {
    const layout = pinLayout(t);
    const forge = makeForge([
      { number: 12, body: admittedBody(12, 11), labels: ['rt:go'] },
      { number: 11, body: 'Requirement root', labels: ['rt:requirement'] },
    ]);
    await cycle(layout, forge, { usagePercent });
    assert.equal(forge.state.roleRuns, 0);
    assert.equal(openInbox(layout.workspace).rows().some((row) => row.kind === 'claim'), false);
  }
});

test('an admitted issue is claimed when usage is under the pause threshold', async (t) => {
  const layout = pinLayout(t);
  const forge = makeForge([
    { number: 16, body: admittedBody(16, 15), labels: ['rt:go'] },
    { number: 15, body: 'Requirement root', labels: ['rt:requirement'] },
  ]);
  const claimIssue = { value: null };
  await cycle(layout, forge, { usagePercent: 12, claimIssue });
  assert.equal(claimIssue.value, 16);
  assert.equal(forge.state.roleRuns, 0);
  assert.ok(openInbox(layout.workspace).row('claim:issue:16'));
});

test('after a claim is marked applied, the next poll claims another issue', async (t) => {
  const layout = pinLayout(t);
  const forge = makeForge([
    { number: 20, body: admittedBody(20, 19), labels: ['rt:go'] },
    { number: 21, body: admittedBody(21, 19), labels: ['rt:go'] },
    { number: 19, body: 'Requirement root', labels: ['rt:requirement'] },
  ]);
  const usagePaused = { value: false };
  const first = { value: null };
  await poll({
    workspace: layout.workspace,
    forge: forge.client,
    usagePaused,
    claimIssue: first,
  });
  assert.equal(first.value, 20);
  const inbox = openInbox(layout.workspace);
  inbox.markApplied('claim:issue:20');
  assert.equal(inbox.applied('claim:issue:20'), true);
  const second = { value: null };
  await poll({
    workspace: layout.workspace,
    forge: forge.client,
    usagePaused,
    claimIssue: second,
  });
  assert.equal(second.value, 21);
});

test('isAdmittedChild accepts ss:* labels and rejects ss:hold, ss:ask, ss:blocked', () => {
  const parentSs = { number: 30, body: 'Requirement root', labels: ['ss:requirement'] };
  const parentRt = { number: 30, body: 'Requirement root', labels: ['rt:requirement'] };
  const child = { number: 31, body: admittedBody(31, 30), labels: ['ss:go'] };

  assert.equal(isAdmittedChild(child, parentSs), true);
  assert.equal(isAdmittedChild(child, parentRt), true);
  assert.equal(isAdmittedChild({ ...child, labels: ['rt:go'] }, parentSs), true);

  for (const blocker of ['ss:hold', 'ss:ask', 'ss:blocked']) {
    assert.equal(isAdmittedChild({ ...child, labels: ['ss:go', blocker] }, parentSs), false);
  }
  assert.equal(isAdmittedChild(child, { number: 30, body: 'Not a req', labels: [] }), false);
});

test('poll claims ss:go/ss:requirement issues and skips ss:blocked or refuses missing Test:', async (t) => {
  const layout = pinLayout(t);
  const forge = makeForge([
    { number: 40, body: 'Requirement: #39\nExpected: ok\nNo test', labels: ['ss:go', 'ss:blocked'] },
    { number: 41, body: 'Requirement: #39\nExpected: ok\nNo test', labels: ['ss:go'] },
    { number: 42, body: admittedBody(42, 39), labels: ['ss:go'] },
    { number: 39, body: 'Requirement root', labels: ['ss:requirement'] },
  ]);
  const claimIssue = { value: null };
  const stats = await poll({
    workspace: layout.workspace,
    forge: forge.client,
    usagePaused: { value: false },
    claimIssue,
  });
  assert.equal(stats.claimedIssue, 42);
  assert.equal(claimIssue.value, 42);
  assert.equal(forge.state.comments.length, 1);
  assert.equal(forge.state.comments[0].number, 41);
  assert.ok(openInbox(layout.workspace).row('claim:issue:42'));
});