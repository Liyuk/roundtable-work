import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  addProject,
  appendDecisionEvent,
  appendOutcomeEvent,
  appendSchedLogEvent,
  appendVetoEvent,
  projectDir,
} from '../runtime/registry.ts';
import {
  formatDecisionRow,
  formatOutcomeRow,
  formatSchedGap,
  formatSchedSpawn,
  formatSchedStage,
  formatSchedStart,
  formatVetoRow,
  readDecisionsJsonl,
  readOutcomesJsonl,
  readVetoJsonl,
} from '../scripts/rt-bench/sources.mjs';

test('appendSchedLogEvent creates state/ and writes formatted start, stage, gap, and spawn lines', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sched-log-'));
  try {
    const slug = 'acme__demo';
    const stateDir = join(projectDir(home, slug), 'state');
    const logPath = join(stateDir, 'sched.log');
    assert.equal(existsSync(stateDir), false);

    const startEv = {
      kind: 'start',
      at: '2026-12-12T10:00:00.000Z',
      pid: 4242,
      dry: false,
      once: true,
      by: 'unit',
      reason: 'boot',
      prevExit: 0,
    };
    const spawnEv = {
      kind: 'spawn',
      at: '2026-12-12T10:00:05.000Z',
      worker: 1,
      slot: 0,
    };
    const stageEv = {
      kind: 'stage',
      at: '2026-12-12T10:01:00.000Z',
      worker: 1,
      rc: 0,
      finalState: 'done',
    };
    const gapEv = {
      kind: 'gap',
      at: '2026-12-12T10:05:00.000Z',
      seconds: 240.4,
    };

    await appendSchedLogEvent(home, slug, startEv);
    await appendSchedLogEvent(home, slug, spawnEv);
    await appendSchedLogEvent(home, slug, stageEv);
    await appendSchedLogEvent(home, slug, gapEv);

    const lines = readFileSync(logPath, 'utf8').trimEnd().split('\n');
    assert.deepEqual(lines, [
      formatSchedStart(startEv),
      formatSchedSpawn(spawnEv),
      formatSchedStage(stageEv),
      formatSchedGap(gapEv),
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('appendVetoEvent creates state/ and writes valid veto.jsonl rows', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-veto-log-'));
  try {
    const slug = 'acme__demo';
    const stateDir = join(projectDir(home, slug), 'state');
    const vetoPath = join(stateDir, 'veto.jsonl');
    assert.equal(existsSync(stateDir), false);

    const ev1 = {
      at: '2026-12-12T11:00:00.000Z',
      kind: 'scope-violation',
      ref: '#42',
      reason: 'touched forbidden path',
    };
    const ev2 = {
      at: '2026-12-12T11:05:00.000Z',
      kind: 'secret-leak',
      ref: 'pr#99',
      reason: 'token in diff',
      id: 'veto-custom-1',
    };

    await appendVetoEvent(home, slug, ev1);
    await appendVetoEvent(home, slug, ev2);

    const text = readFileSync(vetoPath, 'utf8');
    assert.deepEqual(text.trimEnd().split('\n'), [formatVetoRow(ev1), formatVetoRow(ev2)]);

    const parsed = readVetoJsonl(text);
    assert.equal(parsed.malformed, 0);
    assert.equal(parsed.events.length, 2);
    assert.equal(parsed.events[0].kind, 'scope-violation');
    assert.equal(parsed.events[1].id, 'veto-custom-1');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('appendOutcomeEvent creates state/ and writes valid outcomes.jsonl rows', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outcome-log-'));
  try {
    const slug = 'acme__demo';
    const stateDir = join(projectDir(home, slug), 'state');
    const outcomesPath = join(stateDir, 'outcomes.jsonl');
    assert.equal(existsSync(stateDir), false);

    const ev1 = {
      at: '2026-12-12T12:00:00.000Z',
      pr: 101,
      kind: 'rework',
      issue: 50,
      ref: 'abc123',
      reason: 'follow-up fix',
    };
    const ev2 = {
      at: '2026-12-12T12:10:00.000Z',
      pr: 102,
      kind: 'revert',
    };

    await appendOutcomeEvent(home, slug, ev1);
    await appendOutcomeEvent(home, slug, ev2);

    const text = readFileSync(outcomesPath, 'utf8');
    assert.deepEqual(text.trimEnd().split('\n'), [formatOutcomeRow(ev1), formatOutcomeRow(ev2)]);

    const parsed = readOutcomesJsonl(text);
    assert.equal(parsed.malformed, 0);
    assert.equal(parsed.events.length, 2);
    assert.equal(parsed.events[0].pr, 101);
    assert.equal(parsed.events[1].kind, 'revert');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('appendDecisionEvent creates state/ and writes valid decisions.jsonl rows', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-decision-log-'));
  try {
    const slug = 'acme__demo';
    const stateDir = join(projectDir(home, slug), 'state');
    const decisionsPath = join(stateDir, 'decisions.jsonl');
    assert.equal(existsSync(stateDir), false);

    const ev1 = {
      at: '2026-12-12T13:00:00.000Z',
      verdict: 'resolve',
      id: 'dec-1',
      ref: '#55',
      reason: 'tests green',
    };
    const ev2 = {
      at: '2026-12-12T13:05:00.000Z',
      verdict: 'ask-owner',
      ref: null,
      reason: null,
    };

    await appendDecisionEvent(home, slug, ev1);
    await appendDecisionEvent(home, slug, ev2);

    const text = readFileSync(decisionsPath, 'utf8');
    assert.deepEqual(text.trimEnd().split('\n'), [formatDecisionRow(ev1), formatDecisionRow(ev2)]);

    const parsed = readDecisionsJsonl(text);
    assert.equal(parsed.malformed, 0);
    assert.equal(parsed.events.length, 2);
    assert.equal(parsed.events[0].verdict, 'resolve');
    assert.equal(parsed.events[0].id, 'dec-1');
    assert.equal(parsed.events[0].ref, '#55');
    assert.equal(parsed.events[0].reason, 'tests green');
    assert.equal(parsed.events[1].verdict, 'ask-owner');
    assert.equal(parsed.events[1].id, undefined);
    assert.equal(parsed.events[1].ref, undefined);
    assert.equal(parsed.events[1].reason, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('append helpers never throw when state/ cannot be created', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-ledger-err-'));
  try {
    const slug = 'acme__blocked';
    const dir = projectDir(home, slug);
    await addProject(home, { slug, owner: 'acme', repo: 'blocked', checkout: home });
    writeFileSync(join(dir, 'state'), 'not a directory');

    await assert.doesNotReject(() => appendSchedLogEvent(home, slug, {
      kind: 'gap',
      at: '2026-12-12T10:00:00.000Z',
      seconds: 60,
    }));
    await assert.doesNotReject(() => appendVetoEvent(home, slug, {
      at: '2026-12-12T10:00:00.000Z',
      kind: 'host-leak',
      ref: '#1',
      reason: 'leak',
    }));
    await assert.doesNotReject(() => appendOutcomeEvent(home, slug, {
      at: '2026-12-12T10:00:00.000Z',
      pr: 1,
      kind: 'rework',
    }));
    await assert.doesNotReject(() => appendDecisionEvent(home, slug, {
      at: '2026-12-12T10:00:00.000Z',
      verdict: 'stop',
      ref: '#1',
      reason: 'blocked',
    }));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('append helpers never throw on invalid event payloads', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-ledger-invalid-'));
  try {
    const slug = 'acme__invalid';
    const stateDir = join(projectDir(home, slug), 'state');

    await assert.doesNotReject(() => appendSchedLogEvent(home, slug, {
      kind: 'start',
      at: 'not-a-timestamp',
      pid: -1,
    }));
    await assert.doesNotReject(() => appendSchedLogEvent(home, slug, {
      kind: 'unknown',
      at: '2026-12-12T10:00:00.000Z',
    }));
    await assert.doesNotReject(() => appendVetoEvent(home, slug, {
      at: '2026-12-12T10:00:00.000Z',
      kind: 'not-a-kind',
      ref: '#1',
      reason: 'bad',
    }));
    await assert.doesNotReject(() => appendOutcomeEvent(home, slug, {
      at: '2026-12-12T10:00:00.000Z',
      pr: 0,
      kind: 'revert',
    }));
    await assert.doesNotReject(() => appendDecisionEvent(home, slug, {
      at: '2026-12-12T10:00:00.000Z',
      verdict: 'not-a-verdict',
    }));

    assert.equal(existsSync(stateDir), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
