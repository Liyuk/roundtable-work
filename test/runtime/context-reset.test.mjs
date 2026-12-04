import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RESET,
  resolveResetConfig,
  shouldReset,
  buildHandoff,
  handoffToMarkdown,
  buildFreshSeed,
  contextResetEvent,
} from '../../runtime/lib/context-reset.mjs';

test('defaults are 12 turns and 60000 context tokens, and overrides merge over them', () => {
  assert.deepEqual(DEFAULT_RESET, { maxSessionTurns: 12, maxContextTokens: 60000 });
  assert.deepEqual(resolveResetConfig(), { maxSessionTurns: 12, maxContextTokens: 60000 });
  assert.deepEqual(resolveResetConfig({ maxSessionTurns: 3 }), { maxSessionTurns: 3, maxContextTokens: 60000 });
});

test('resolveResetConfig rejects non-positive-integer thresholds with TypeError', () => {
  for (const bad of [0, -1, 1.5, '12', NaN]) {
    assert.throws(() => resolveResetConfig({ maxSessionTurns: bad }), TypeError);
    assert.throws(() => resolveResetConfig({ maxContextTokens: bad }), TypeError);
  }
});

test('below both thresholds there is no reset (backward compatible)', () => {
  assert.deepEqual(shouldReset({ turns: 11, contextTokens: 59999 }), { reset: false, reason: null });
  assert.deepEqual(shouldReset({ turns: 0, contextTokens: 0 }), { reset: false, reason: null });
});

test('turn threshold triggers a reset with reason turns, and is configurable', () => {
  assert.deepEqual(shouldReset({ turns: 12, contextTokens: 10 }), { reset: true, reason: 'turns' });
  assert.deepEqual(shouldReset({ turns: 5, contextTokens: 10 }, resolveResetConfig({ maxSessionTurns: 5 })), { reset: true, reason: 'turns' });
  assert.deepEqual(shouldReset({ turns: 11, contextTokens: 10 }, resolveResetConfig({ maxSessionTurns: 20 })), { reset: false, reason: null });
});

test('context token threshold triggers a reset with reason tokens, and is configurable', () => {
  assert.deepEqual(shouldReset({ turns: 1, contextTokens: 60000 }), { reset: true, reason: 'tokens' });
  assert.deepEqual(shouldReset({ turns: 1, contextTokens: 900 }, resolveResetConfig({ maxContextTokens: 900 })), { reset: true, reason: 'tokens' });
  assert.deepEqual(shouldReset({ turns: 1, contextTokens: 61000 }, resolveResetConfig({ maxContextTokens: 90000 })), { reset: false, reason: null });
});

test('buildHandoff has all six keys, with arrays and strings defaulted', () => {
  assert.deepEqual(buildHandoff({}), {
    goal: '',
    completed: [],
    verifiedFacts: [],
    openBlockers: [],
    touchedFiles: [],
    nextStep: '',
  });
  const full = buildHandoff({ goal: 'g', completed: ['a'], verifiedFacts: ['f'], openBlockers: ['b'], touchedFiles: ['x.mjs'], nextStep: 'n' });
  assert.deepEqual(full, { goal: 'g', completed: ['a'], verifiedFacts: ['f'], openBlockers: ['b'], touchedFiles: ['x.mjs'], nextStep: 'n' });
});

test('handoffToMarkdown carries every field', () => {
  const md = handoffToMarkdown(buildHandoff({ goal: 'GOAL-X', completed: ['DONE-1'], verifiedFacts: ['FACT-1'], openBlockers: ['BLOCK-1'], touchedFiles: ['runtime/a.mjs'], nextStep: 'NEXT-X' }));
  for (const s of ['GOAL-X', 'DONE-1', 'FACT-1', 'BLOCK-1', 'runtime/a.mjs', 'NEXT-X']) assert.ok(md.includes(s), `missing ${s}`);
});

test('fresh seed is the base prompt followed by the handoff only, not the prior transcript', () => {
  const handoff = buildHandoff({ goal: 'GOAL-X', nextStep: 'NEXT-X' });
  const seed = buildFreshSeed({ basePrompt: 'BASE-PROMPT', handoff });
  assert.ok(seed.startsWith('BASE-PROMPT'));
  assert.ok(seed.includes('GOAL-X') && seed.includes('NEXT-X'));
  assert.equal(seed, `BASE-PROMPT\n\n${handoffToMarkdown(handoff)}`);
});

test('context_reset event has the required shape and rejects unknown reasons', () => {
  assert.deepEqual(contextResetEvent({ reason: 'turns', priorTurns: 12, handoffBytes: 340 }), {
    type: 'context_reset',
    reason: 'turns',
    priorTurns: 12,
    handoffBytes: 340,
  });
  assert.deepEqual(contextResetEvent({ reason: 'tokens', priorTurns: 3, handoffBytes: 0 }).reason, 'tokens');
  assert.throws(() => contextResetEvent({ reason: 'time', priorTurns: 1, handoffBytes: 1 }), TypeError);
});
