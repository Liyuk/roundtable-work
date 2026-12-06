import test from 'node:test';
import assert from 'node:assert/strict';
import { checkModel, unpinnedFields, boundaryGaps } from '../lib/property-checker.mjs';

const counter = {
  init: { n: 0 },
  actions: {
    inc: {
      guard: (s) => s.n < 3,
      effect: (s) => {
        if (s.n >= 3) throw new RangeError('full');
        return { n: s.n + 1 };
      },
      post: (before, after) => after.n === before.n + 1,
    },
    reset: {
      guard: (s) => s.n > 0,
      effect: (s) => {
        if (s.n === 0) throw new RangeError('empty');
        return { n: 0 };
      },
    },
  },
  invariants: { bounded: (s) => s.n >= 0 && s.n <= 3 },
  goal: { name: 'reaches three', holds: (s) => s.n === 3 },
};

test('catches an invariant violation and returns the trace to it', () => {
  const unbounded = {
    init: { n: 0 },
    actions: { inc: { guard: () => true, effect: (s) => ({ n: s.n + 1 }) } },
    invariants: { bounded: (s) => s.n <= 3 },
  };
  const result = checkModel(unbounded);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.property, 'invariant');
  assert.equal(result.name, 'bounded');
  assert.deepEqual(result.trace, ['inc', 'inc', 'inc', 'inc']);
});

test('catches an action the model says is refused but the implementation accepts', () => {
  const lax = {
    init: { n: 0 },
    actions: { inc: { guard: (s) => s.n < 3, effect: (s) => ({ n: s.n + 1 }) } },
  };
  const result = checkModel(lax);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.property, 'precondition');
  assert.deepEqual(result.trace, ['inc', 'inc', 'inc', 'inc']);
});

test('catches an action the model says is accepted but the implementation refuses', () => {
  const strict = {
    init: { n: 0 },
    actions: {
      inc: {
        guard: () => true,
        effect: (s) => {
          if (s.n === 1) throw new RangeError('refused');
          return { n: s.n + 1 };
        },
      },
    },
  };
  const result = checkModel(strict);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.property, 'precondition');
  assert.deepEqual(result.trace, ['inc', 'inc']);
});

test('catches a postcondition violation', () => {
  const model = {
    init: { n: 0 },
    actions: { inc: { guard: () => true, effect: (s) => ({ n: s.n + 2 }), post: (b, a) => a.n === b.n + 1 } },
  };
  const result = checkModel(model);
  assert.equal(result.property, 'postcondition');
  assert.deepEqual(result.trace, ['inc']);
});

test('catches an effect that mutates its input state', () => {
  const model = {
    init: { n: 0 },
    actions: { inc: { guard: () => true, effect: (s) => { s.n += 1; return s; } } },
  };
  assert.equal(checkModel(model).property, 'transition');
});

test('catches a missing goal within the bound (liveness)', () => {
  const result = checkModel({ ...counter, goal: { name: 'reaches seven', holds: (s) => s.n === 7 } });
  assert.equal(result.verdict, 'fail');
  assert.equal(result.property, 'liveness');
  assert.equal(result.name, 'reaches seven');
});

test('passes a valid state-machine fixture over all reachable states', () => {
  const result = checkModel(counter);
  assert.deepEqual(result, { verdict: 'pass', explored: 4, complete: true });
});

test('stops at the state bound and reports the exploration as incomplete', () => {
  const result = checkModel({ ...counter, goal: undefined }, { maxStates: 2 });
  assert.deepEqual(result, { verdict: 'pass', explored: 2, complete: false });
});

test('self-audit reports an unpinned field whose mutation the assertion misses', () => {
  const assertion = (s) => s.status === 'ok';
  assert.deepEqual(unpinnedFields(assertion, { status: 'ok', count: 3 }, ['status', 'count']), ['count']);
});

test('self-audit passes an assertion that pins every field', () => {
  const assertion = (s) => s.status === 'ok' && s.count === 3;
  assert.deepEqual(unpinnedFields(assertion, { status: 'ok', count: 3 }, ['status', 'count']), []);
});

test('boundary self-audit reports the missing probe classes', () => {
  assert.deepEqual(boundaryGaps([0, 5], { min: 0, max: 10 }), ['negative', 'fraction', 'outOfBounds']);
});

test('boundary self-audit is clean when every probe class is covered', () => {
  assert.deepEqual(boundaryGaps([0, -1, 0.5, 11], { min: 0, max: 10 }), []);
});
