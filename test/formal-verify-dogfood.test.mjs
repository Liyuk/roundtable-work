import test from 'node:test';
import assert from 'node:assert/strict';
import { checkModel } from '../lib/property-checker.mjs';
import { decide } from '../runtime/lib/machine.mjs';

const doneGate = (validate) => ({
  init: { ci: false, reviewed: false, decision: null },
  actions: {
    greenCi: { guard: () => true, effect: (s) => ({ ...s, ci: true }) },
    accept: { guard: () => true, effect: (s) => ({ ...s, reviewed: true }) },
    done: {
      guard: (s) => s.ci && s.reviewed,
      effect: (s) => ({ ...s, decision: validate({ decision: 'done', pr: 754, ciGreen: s.ci, reviewAccepted: s.reviewed }).decision }),
    },
  },
  invariants: { doneNeedsGreenAndReview: (s) => s.decision !== 'done' || (s.ci && s.reviewed) },
  goal: { name: 'done is reachable', holds: (s) => s.decision === 'done' },
});

test('the real decide() passes the done-gate model and reaches done', () => {
  assert.equal(checkModel(doneGate(decide)).verdict, 'pass');
});

test('a planted bug that ignores green CI fails with a trace', () => {
  const ignoresCi = (input) => decide({ ...input, ciGreen: true });
  const result = checkModel(doneGate(ignoresCi));
  assert.equal(result.verdict, 'fail');
  assert.equal(result.property, 'precondition');
  assert.equal(result.name, 'done');
  assert.deepEqual(result.trace, ['accept', 'done']);
});
