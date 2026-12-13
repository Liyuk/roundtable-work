import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_VERDICTS,
  OUTCOME_KINDS,
  VETO_KINDS,
  formatDecisionRow,
  formatOutcomeRow,
  formatSchedGap,
  formatSchedSpawn,
  formatSchedStage,
  formatSchedStart,
  formatVetoRow,
  readDecisionsJsonl,
  readInterventions,
  readInterventionsJsonl,
  readJsonRows,
  readMerges,
  readOutcomesJsonl,
  readRunsStages,
  readRunsUsage,
  readVetoJsonl,
  waitsFromInterventions,
} from '../scripts/rt-bench/sources.mjs';
import { readSchedLog } from '../scripts/rt-bench/sched-log.mjs';
import { appendOutcome, appendSchedGap, appendSchedSpawn, appendSchedStage, appendSchedStart, appendVeto, collect, runBench } from '../scripts/rt-bench.mjs';

// Layouts are defined in the header of scripts/rt-bench/sources.mjs. Expected instants are literals
// worked out by hand from the US Pacific rules (PST UTC-8, PDT UTC-7) and UTC+8 for CST.
// 2026-03-08 is the spring-forward day and 2026-11-01 the fall-back day in America/Los_Angeles.

test('Pacific standard time row converts with UTC-8', () => {
  const { events } = readInterventions('2026-11-15 10:00\tdecision\t#391\tanswer');
  assert.deepEqual(events, [
    { at: '2026-11-15T18:00:00.000Z', kind: 'decision', ref: '#391', raw: '2026-11-15 10:00\tdecision\t#391\tanswer' },
  ]);
});

test('Pacific daylight time rows convert with UTC-7 on both sides of the DST changes', () => {
  const { events } = readInterventions(
    ['2026-03-08 01:30\tliveness\t#1', '2026-03-08 10:00\tliveness\t#2', '2026-10-31 10:00\tliveness\t#3', '2026-11-02 10:00\tliveness\t#4'].join('\n'),
  );
  assert.deepEqual(events.map((e) => e.at), [
    '2026-03-08T09:30:00.000Z', // still PST before 02:00 spring-forward
    '2026-03-08T17:00:00.000Z', // PDT
    '2026-10-31T17:00:00.000Z', // PDT
    '2026-11-02T18:00:00.000Z', // PST after fall-back
  ]);
});

test('ISO T separator and seconds are accepted', () => {
  const { events } = readInterventions('2026-11-15T10:00:30\tliveness\t#5');
  assert.equal(events[0].at, '2026-11-15T18:00:30.000Z');
});

test('date-only intervention rows are anchored at 23:59:59 Pacific and form a contiguous sequence', () => {
  const { events, malformed } = readInterventions(['2026-10-31', '2026-11-01', '2026-11-02'].map((d) => `${d}\tself-repair\tnone`).join('\n'));
  assert.equal(malformed, 0);
  assert.deepEqual(events.map((e) => e.at), [
    '2026-11-01T06:59:59.000Z', // 23:59:59 PDT
    '2026-11-02T07:59:59.000Z', // 23:59:59 PST, the day after the DST change
    '2026-11-03T07:59:59.000Z',
  ]);
});

test('UTC+8 merge rows convert with +8, marked CST or UTC+8', () => {
  const { events, malformed } = readMerges(['2026-11-16 09:55 CST\t#101', '2026-11-16 09:55:10 UTC+8\t#102'].join('\n'));
  assert.equal(malformed, 0);
  assert.deepEqual(events.map((e) => [e.at, e.kind, e.ref]), [
    ['2026-11-16T01:55:00.000Z', 'merge', '#101'],
    ['2026-11-16T01:55:10.000Z', 'merge', '#102'],
  ]);
});

test('date-only merge rows are anchored at 23:59:59 in UTC+8', () => {
  const { events } = readMerges('2026-11-16 CST\t#103');
  assert.equal(events[0].at, '2026-11-16T15:59:59.000Z');
});

test('malformed rows are counted, never converted to a zero or a rolled-over date', () => {
  const text = [
    'not a row',
    '2026-02-30 10:00\tdecision\t#1', // no such date
    '2026-11-15 24:00\tdecision\t#2', // hour out of range
    '2026-11-15 10:00\tdecision', // missing ref
    '2026-11-15 10:00 PM\tdecision\t#3', // unknown format
    '2026-11-15 10:00\tdecision\t#4', // valid
  ].join('\n');
  const { events, malformed } = readInterventions(text);
  assert.equal(malformed, 5);
  assert.deepEqual(events.map((e) => e.ref), ['#4']);
});

test('merge rows without a UTC+8 marker are malformed', () => {
  const { events, malformed } = readMerges('2026-11-16 09:55\t#104\n2026-11-16 09:55 PST\t#105');
  assert.equal(malformed, 2);
  assert.deepEqual(events, []);
});

test('blank lines are ignored and lastSeen is the latest parsed instant, ignoring malformed rows', () => {
  const text = ['2026-11-16 10:00\tliveness\t#1', '', 'garbage', '2026-11-15 10:00\tliveness\t#2', ''].join('\n');
  const { events, malformed, lastSeen } = readInterventions(text);
  assert.equal(events.length, 2);
  assert.equal(malformed, 1);
  assert.equal(lastSeen, '2026-11-16T18:00:00.000Z');
});

test('empty input yields no events, zero malformed rows and no lastSeen', () => {
  assert.deepEqual(readMerges(''), { events: [], malformed: 0, lastSeen: null });
});

test('JSON rows keep rows with a valid at as UTC ISO and skip bad JSON or a missing at', () => {
  const text = ['{"at":"2026-11-16T10:00:00+00:00","issue":1,"inTok":2,"outTok":3,"parseOk":true}', 'not json', '{"issue":2}', '{"at":"2026-11-16T02:00:00Z","running":0}'].join('\n');
  const { events, malformed, lastSeen } = readJsonRows(text);
  assert.equal(malformed, 2);
  assert.deepEqual(events.map((e) => [e.at, e.issue ?? e.running]), [['2026-11-16T10:00:00.000Z', 1], ['2026-11-16T02:00:00.000Z', 0]]);
  assert.equal(lastSeen, '2026-11-16T10:00:00.000Z');
});

test('readRunsUsage derives usage rows from runs.jsonl and skips tokens: null rows', () => {
  const text = [
    JSON.stringify({
      at: '2026-12-11T13:14:32.911Z', slug: 'owner__repo', issue: 1030, lane: '1', stage: 'implement',
      role: 'implementer', model: 'gemini-4-hydrogen-medium', status: 'ok', durationMs: 1000,
      tokens: { input: 131519, output: 34000, thinking: 19563, cacheRead: 2102852, total: 165519 },
    }),
    JSON.stringify({
      at: '2026-12-11T13:14:33.410Z', slug: 'owner__repo', issue: 1030, lane: '1', stage: 'local-check',
      role: 'local-check', model: null, status: 'ok', durationMs: 391, tokens: null, checkExit: 0,
    }),
    JSON.stringify({
      at: '2026-12-11T13:15:00.000Z', slug: 'owner__repo', issue: 1030, lane: '1', stage: 'review',
      role: 'reviewer', model: 'gemini-4-hydrogen-medium', status: 'error', durationMs: 500,
      tokens: { input: 100, output: 20 },
    }),
    'not json',
    JSON.stringify({ issue: 1030, tokens: { input: 1, output: 2 } }),
    JSON.stringify({ at: '2026-12-11T13:16:00.000Z', issue: 1030, tokens: 42 }),
    '',
  ].join('\n');
  const { events, malformed, lastSeen } = readRunsUsage(text);
  assert.equal(malformed, 3);
  assert.equal(events.length, 2);
  assert.deepEqual(
    events.map(({ at, issue, role, model, inTok, outTok, parseOk }) => ({ at, issue, role, model, inTok, outTok, parseOk })),
    [
      {
        at: '2026-12-11T13:14:32.911Z', issue: 1030, role: 'implementer', model: 'gemini-4-hydrogen-medium',
        inTok: 131519, outTok: 34000, parseOk: true,
      },
      {
        at: '2026-12-11T13:15:00.000Z', issue: 1030, role: 'reviewer', model: 'gemini-4-hydrogen-medium',
        inTok: 100, outTok: 20, parseOk: false,
      },
    ],
  );
  assert.equal(lastSeen, '2026-12-11T13:15:00.000Z');
});

test('readInterventionsJsonl maps category to kind, preserves eventKind, and counts malformed rows', () => {
  const text = [
    JSON.stringify({
      v: 1, id: 'iv:1', at: '2026-11-15T18:00:00.000Z', category: 'decision', ref: '#391',
      reason: 'owner blocked', internalized: 'no', source: 'owner', kind: 'pause',
    }),
    JSON.stringify({
      v: 1, id: 'iv:2', at: '2026-11-16T02:00:00+00:00', category: 'liveness', ref: '#400',
      reason: 'CI stayed red', internalized: 'no', source: 'self', kind: 'pause',
    }),
    JSON.stringify({
      v: 1, id: 'iv:3', at: '2026-11-16T04:00:00.000Z', category: 'decision', ref: '#391',
      reason: 'owner unblocked', internalized: 'no', source: 'owner', kind: 'resume',
    }),
    'not json',
    JSON.stringify({ at: '2026-11-16T05:00:00.000Z', ref: '#1' }), // missing category
    JSON.stringify({ at: '2026-11-16T05:00:00.000Z', category: 'decision' }), // missing ref
    JSON.stringify({ category: 'decision', ref: '#2' }), // missing at
    '',
  ].join('\n');
  const { events, malformed, lastSeen } = readInterventionsJsonl(text);
  assert.equal(malformed, 4);
  assert.equal(lastSeen, '2026-11-16T04:00:00.000Z');
  assert.deepEqual(
    events.map(({ at, kind, ref, source, eventKind, id }) => ({ at, kind, ref, source, eventKind, id })),
    [
      { at: '2026-11-15T18:00:00.000Z', kind: 'decision', ref: '#391', source: 'owner', eventKind: 'pause', id: 'iv:1' },
      { at: '2026-11-16T02:00:00.000Z', kind: 'liveness', ref: '#400', source: 'self', eventKind: 'pause', id: 'iv:2' },
      { at: '2026-11-16T04:00:00.000Z', kind: 'decision', ref: '#391', source: 'owner', eventKind: 'resume', id: 'iv:3' },
    ],
  );
});

test('sched.log formatters emit lines parsed cleanly by readSchedLog', () => {
  const lines = [
    formatSchedStart({ at: '2026-12-12T10:00:00.000Z', pid: 101, by: 'unit', reason: 'boot', prevExit: 0 }),
    formatSchedStart({ at: '2026-12-12T11:00:00.000Z', pid: 102, by: 'manual' }),
    formatSchedGap({ at: '2026-12-12T11:10:00.000Z', seconds: 90 }),
    formatSchedSpawn({ at: '2026-12-12T11:11:00.000Z', worker: 1055, slot: 1 }),
    formatSchedStage({ at: '2026-12-12T11:15:00.000Z', worker: 1055, rc: 124, finalState: 'timeout' }),
    formatSchedStage({ at: '2026-12-12T11:20:00.000Z', worker: 1056, rc: -15 }),
  ];
  const parsed = readSchedLog(lines.join('\n'));
  assert.equal(parsed.malformed, 0);
  assert.equal(parsed.lastSeen, '2026-12-12T11:20:00.000Z');
  assert.deepEqual(parsed.events.map((e) => e.kind), ['start', 'start', 'gap', 'spawn', 'stage', 'stage']);
  assert.deepEqual(parsed.events.filter((e) => e.kind === 'start').map((e) => [e.pid, e.by]), [[101, 'first'], [102, 'manual']]);
  assert.equal(parsed.events[2].seconds, 90);
  assert.equal(parsed.events[2].resumedAt, '2026-12-12T11:10:00.000Z');
  assert.deepEqual(parsed.events.filter((e) => e.kind === 'stage').map((e) => [e.worker, e.rc, e.finalState]), [
    [1055, 124, 'timeout'],
    [1056, -15, null],
  ]);
  assert.throws(() => formatSchedStart({ at: '2026-12-12T10:00:00Z', pid: 0 }), TypeError);
  assert.throws(() => formatSchedStart({ at: '2026-12-12T10:00:00Z', pid: 1, by: 'bot' }), TypeError);
  assert.throws(() => formatSchedStage({ at: '2026-12-12T10:00:00Z', worker: -1, rc: 0 }), TypeError);
});

test('formatVetoRow and readVetoJsonl cover all closed veto kinds and reject unknown kinds', () => {
  const rows = VETO_KINDS.map((kind, i) => formatVetoRow({
    at: `2026-12-12T1${i}:00:00.000Z`,
    kind,
    ref: `#${100 + i}`,
    reason: `reason\nfor ${kind}`,
  }));
  const text = [...rows, JSON.stringify({ v: 1, at: '2026-12-12T15:00:00Z', kind: 'other', ref: '#1', reason: 'ignored' }), 'bad json'].join('\n');
  const parsed = readVetoJsonl(text);
  assert.equal(parsed.malformed, 2);
  assert.deepEqual(parsed.events.map((e) => e.kind), VETO_KINDS);
  assert.equal(parsed.events[0].reason, 'reason for scope-violation');
  assert.equal(parsed.lastSeen, '2026-12-12T13:00:00.000Z');
  assert.throws(() => formatVetoRow({ at: '2026-12-12T10:00:00Z', kind: 'nope', ref: '#1', reason: 'x' }), TypeError);
});

test('formatOutcomeRow and readOutcomesJsonl cover rework and revert and count malformed rows', () => {
  const rows = OUTCOME_KINDS.map((kind, i) => formatOutcomeRow({
    at: `2026-12-12T1${i}:30:00.000Z`,
    pr: 200 + i,
    kind,
    issue: 1055,
    reason: 'follow-up fix',
  }));
  const text = [...rows, JSON.stringify({ at: '2026-12-12T15:00:00Z', pr: 1, kind: 'merged' }), JSON.stringify({ at: '2026-12-12T15:00:00Z', pr: 0, kind: 'rework' }), 'not json'].join('\n');
  const parsed = readOutcomesJsonl(text);
  assert.equal(parsed.malformed, 3);
  assert.deepEqual(parsed.events.map((e) => [e.pr, e.kind, e.issue]), [[200, 'rework', 1055], [201, 'revert', 1055]]);
  assert.equal(parsed.lastSeen, '2026-12-12T11:30:00.000Z');
  assert.throws(() => formatOutcomeRow({ at: '2026-12-12T10:00:00Z', pr: 1, kind: 'ok' }), TypeError);
  assert.throws(() => formatOutcomeRow({ at: '2026-12-12T10:00:00Z', pr: -5, kind: 'revert' }), TypeError);
});

test('readDecisionsJsonl keeps valid verdicts, normalizes at to UTC ISO, preserves fields, and counts malformed rows', () => {
  assert.deepEqual(DECISION_VERDICTS, ['resolve', 'ask-owner', 'stop', 'invalid']);
  const text = [
    JSON.stringify({ at: '2026-12-12T12:00:00+02:00', verdict: 'resolve', issue: 101, reason: 'clear spec' }),
    JSON.stringify({ at: '2026-12-12T11:00:00Z', verdict: 'ask-owner', issue: 102 }),
    JSON.stringify({ at: '2026-12-12T11:30:00.000Z', verdict: 'stop', issue: 103, by: 'owner' }),
    JSON.stringify({ at: '2026-12-12T10:30:00-08:00', verdict: 'invalid', issue: 104 }),
    JSON.stringify({ at: '2026-12-12T19:00:00Z', verdict: 'fallback', issue: 105 }),
    JSON.stringify({ at: '2026-12-12T19:05:00Z', verdict: 'timeout-default', issue: 106 }),
    JSON.stringify({ at: '2026-12-12T19:10:00Z', verdict: 'unknown', issue: 107 }),
    JSON.stringify({ at: '2026-12-12T19:15:00Z', issue: 108 }),
    JSON.stringify({ at: 'not-a-date', verdict: 'resolve', issue: 109 }),
    JSON.stringify({ verdict: 'resolve', issue: 110 }),
    'not json',
    '',
  ].join('\n');
  const parsed = readDecisionsJsonl(text);
  assert.equal(parsed.malformed, 7);
  assert.equal(parsed.lastSeen, '2026-12-12T18:30:00.000Z');
  assert.deepEqual(
    parsed.events.map(({ at, verdict, issue, reason, by }) => ({ at, verdict, issue, reason, by })),
    [
      { at: '2026-12-12T10:00:00.000Z', verdict: 'resolve', issue: 101, reason: 'clear spec', by: undefined },
      { at: '2026-12-12T11:00:00.000Z', verdict: 'ask-owner', issue: 102, reason: undefined, by: undefined },
      { at: '2026-12-12T11:30:00.000Z', verdict: 'stop', issue: 103, reason: undefined, by: 'owner' },
      { at: '2026-12-12T18:30:00.000Z', verdict: 'invalid', issue: 104, reason: undefined, by: undefined },
    ],
  );
  assert.deepEqual(readDecisionsJsonl(''), { events: [], malformed: 0, lastSeen: null });
});

test('formatDecisionRow formats valid rows, optional fields, round-trips via readDecisionsJsonl, and rejects invalid inputs', () => {
  const minimal = formatDecisionRow({ at: '2026-12-12T12:00:00+02:00', verdict: 'resolve' });
  assert.deepEqual(JSON.parse(minimal), { v: 1, at: '2026-12-12T10:00:00.000Z', verdict: 'resolve' });

  const full = formatDecisionRow({
    at: '2026-12-12T11:30:00Z',
    verdict: 'ask-owner',
    id: '  dec:1\n',
    ref: '#1086\tfoo',
    reason: 'needs\nowner   input',
  });
  assert.deepEqual(JSON.parse(full), {
    v: 1,
    at: '2026-12-12T11:30:00.000Z',
    verdict: 'ask-owner',
    id: 'dec:1',
    ref: '#1086 foo',
    reason: 'needs owner input',
  });

  const allVerdicts = DECISION_VERDICTS.map((verdict, i) => formatDecisionRow({
    at: `2026-12-12T1${i}:00:00.000Z`,
    verdict,
    id: i === 0 ? null : `d${i}`,
    ref: i === 0 ? undefined : `#${100 + i}`,
    reason: i === 0 ? null : `reason for ${verdict}`,
  }));
  assert.equal('id' in JSON.parse(allVerdicts[0]), false);
  assert.equal('ref' in JSON.parse(allVerdicts[0]), false);
  assert.equal('reason' in JSON.parse(allVerdicts[0]), false);

  const parsed = readDecisionsJsonl([...allVerdicts, 'bad json'].join('\n'));
  assert.equal(parsed.malformed, 1);
  assert.deepEqual(parsed.events.map((e) => e.verdict), DECISION_VERDICTS);
  assert.equal(parsed.lastSeen, '2026-12-12T13:00:00.000Z');
  assert.equal(parsed.events[1].id, 'd1');
  assert.equal(parsed.events[1].ref, '#101');
  assert.equal(parsed.events[1].reason, 'reason for ask-owner');

  assert.throws(() => formatDecisionRow({ at: '2026-12-12T10:00:00Z', verdict: 'unknown' }), TypeError);
  assert.throws(() => formatDecisionRow({ at: '2026-12-12T10:00:00Z', verdict: undefined }), TypeError);
  assert.throws(() => formatDecisionRow({ at: 'not-a-date', verdict: 'resolve' }), TypeError);
  assert.throws(() => formatDecisionRow({ at: 12345, verdict: 'resolve' }), TypeError);
  assert.throws(() => formatDecisionRow({ at: '2026-12-12T10:00:00Z', verdict: 'stop', reason: '   ' }), TypeError);
});

test('readRunsStages derives U5 stage events from runs.jsonl statuses', () => {
  const text = [
    JSON.stringify({ at: '2026-12-12T10:00:00Z', issue: 1, status: 'ok' }),
    JSON.stringify({ at: '2026-12-12T10:01:00Z', issue: 2, status: 'timeout' }),
    JSON.stringify({ at: '2026-12-12T10:02:00Z', issue: 3, status: 'killed' }),
    JSON.stringify({ at: '2026-12-12T10:03:00Z', issue: 4, status: 'error', checkExit: 2 }),
    JSON.stringify({ at: '2026-12-12T10:04:00Z', issue: 5, status: 'error' }),
    'not json',
  ].join('\n');
  const parsed = readRunsStages(text);
  assert.equal(parsed.malformed, 1);
  assert.deepEqual(parsed.events.map((e) => [e.worker, e.rc, e.finalState]), [
    [1, 0, 'ok'],
    [2, 124, 'timeout'],
    [3, -15, 'killed'],
    [4, 2, 'error'],
    [5, 1, 'error'],
  ]);
});

test('append helpers write ledgers parsed by collect and scored by runBench', async () => {
  const files = {};
  const io = {
    async readText(path) { return path in files ? files[path] : null; },
    async appendText(path, text) { files[path] = (files[path] ?? '') + text; },
  };
  const proj = '/fixture/v2-writers';
  const stateDir = `${proj}/state`;
  await appendSchedStart(stateDir, { at: '2026-11-16T20:00:00Z', pid: 10, by: 'unit' }, io);
  await appendSchedStart(stateDir, { at: '2026-11-16T21:00:00Z', pid: 11, by: 'manual' }, io);
  await appendSchedGap(stateDir, { at: '2026-11-16T21:30:00Z', seconds: 120 }, io);
  await appendSchedSpawn(stateDir, { at: '2026-11-16T21:35:00Z', worker: 1055, slot: 1 }, io);
  await appendSchedStage(stateDir, { at: '2026-11-16T22:00:00Z', worker: 1055, rc: 124, finalState: 'timeout' }, io);
  await appendVeto(stateDir, { at: '2026-11-16T22:10:00Z', kind: 'scope-violation', ref: '#1055', reason: 'out of scope' }, io);
  await appendOutcome(stateDir, { at: '2026-11-16T22:20:00Z', pr: 99, kind: 'rework' }, io);
  await io.appendText(`${stateDir}/interventions.jsonl`, JSON.stringify({
    v: 1, id: 'iv:self1', at: '2026-11-16T22:30:00Z', category: 'liveness', ref: '#1055', reason: 'self check', internalized: 'yes', source: 'self',
  }) + '\n');

  const sources = await collect(io, proj, { projectDir: proj, noGithub: true });
  assert.equal(sources.schedStarts.events.length, 2);
  assert.equal(sources.schedGaps.events.length, 1);
  assert.equal(sources.stages.events.length, 1);
  assert.equal(sources.vetoes.events.length, 1);
  assert.equal(sources.outcomes.events.length, 1);
  assert.equal(sources.self.events.length, 1);

  const { results } = runBench(sources, Date.parse('2026-11-17T00:00:00Z'));
  const byId = Object.fromEntries(results.map((r) => [r.id, r]));
  for (const id of ['U1', 'U2', 'U3', 'U4', 'U5', 'U6']) {
    assert.equal(byId[id].measurable, true, `${id} should be measurable`);
  }
  assert.equal(byId.U3.value, 1);
  assert.equal(byId.U5.value, 1);
  assert.equal(byId.U6.value, 1);
});

test('collect falls back to runs.jsonl for U5 stages when sched.log is absent', async () => {
  const proj = '/fixture/v2-runs-stages';
  const files = {
    [`${proj}/logs/runs.jsonl`]: [
      JSON.stringify({ at: '2026-11-16T22:00:00Z', issue: 1055, role: 'implementer', status: 'timeout', tokens: { input: 10, output: 5 } }),
      JSON.stringify({ at: '2026-11-16T22:05:00Z', issue: 1055, role: 'local-check', status: 'ok', tokens: null, checkExit: 0 }),
    ].join('\n') + '\n',
  };
  const io = { async readText(path) { return path in files ? files[path] : null; } };
  const sources = await collect(io, proj, { projectDir: proj, noGithub: true });
  assert.equal(sources.stages.events.length, 2);
  const { results } = runBench(sources, Date.parse('2026-11-17T00:00:00Z'));
  const u5 = results.find((r) => r.id === 'U5');
  assert.equal(u5.measurable, true);
  assert.equal(u5.value, 1);
});

test('waitsFromInterventions returns empty spans and undefined asOf for empty input', () => {
  assert.deepEqual(waitsFromInterventions(), { asOf: undefined, spans: [] });
  assert.deepEqual(waitsFromInterventions(null), { asOf: undefined, spans: [] });
  assert.deepEqual(waitsFromInterventions({ events: [] }), { asOf: undefined, spans: [] });
});

test('waitsFromInterventions pairs chronological pause and resume rows and leaves open waits', () => {
  const text = [
    JSON.stringify({ v: 1, at: '2026-11-16T04:00:00.000Z', category: 'decision', ref: '#391', kind: 'resume' }),
    JSON.stringify({ v: 1, at: '2026-11-15T18:00:00.000Z', category: 'decision', ref: '#391', kind: 'pause' }),
    JSON.stringify({ v: 1, at: '2026-11-16T02:00:00.000Z', category: 'liveness', ref: '#400', kind: 'pause', redLine: true }),
    JSON.stringify({ v: 1, at: '2026-11-16T05:00:00.000Z', category: 'decision', ref: '#999', kind: 'resume' }), // unmatched resume ignored
    JSON.stringify({ v: 1, at: '2026-11-16T06:00:00.000Z', category: 'self-repair', ref: '#500' }), // no eventKind
  ].join('\n');
  const parsed = readInterventionsJsonl(text);
  const waits = waitsFromInterventions(parsed);
  assert.equal(waits.asOf, Date.parse('2026-11-16T06:00:00.000Z'));
  assert.deepEqual(waits.spans, [
    { issue: 391, label: '#391', startedAt: '2026-11-15T18:00:00.000Z', endedAt: '2026-11-16T04:00:00.000Z', redLine: false },
    { issue: 400, label: '#400', startedAt: '2026-11-16T02:00:00.000Z', endedAt: null, redLine: true },
  ]);
});

test('waitsFromInterventions handles multiple refs, numeric without #, non-numeric labels, and explicit asOf', () => {
  const sourceAsOf = Date.parse('2026-11-17T00:00:00.000Z');
  const waits = waitsFromInterventions({
    asOf: sourceAsOf,
    events: [
      { at: '2026-11-16T10:00:00.000Z', kind: 'decision', ref: '123', eventKind: 'pause' },
      { at: '2026-11-16T11:00:00.000Z', kind: 'decision', ref: 'deploy-window', eventKind: 'pause' },
      { at: '2026-11-16T12:00:00.000Z', kind: 'decision', ref: '123', eventKind: 'pause' },
      { at: '2026-11-16T13:00:00.000Z', kind: 'decision', ref: '123', eventKind: 'resume' },
      { at: '2026-11-16T14:00:00.000Z', kind: 'decision', ref: 'deploy-window', eventKind: 'resume' },
    ],
  });
  assert.equal(waits.asOf, sourceAsOf);
  assert.deepEqual(waits.spans, [
    { issue: 123, label: '123', startedAt: '2026-11-16T10:00:00.000Z', endedAt: '2026-11-16T13:00:00.000Z', redLine: false },
    { issue: null, label: 'deploy-window', startedAt: '2026-11-16T11:00:00.000Z', endedAt: '2026-11-16T14:00:00.000Z', redLine: false },
    { issue: 123, label: '123', startedAt: '2026-11-16T12:00:00.000Z', endedAt: null, redLine: false },
  ]);
});
