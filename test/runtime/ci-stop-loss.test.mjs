import test from 'node:test';
import assert from 'node:assert/strict';
import { createAftercareDispatcher } from '../../runtime/lib/aftercare.mjs';
import { CI_FIX_ROUND_CAP } from '../../runtime/lib/recovery.mjs';

const ciFailure = (headSha) => ({ record: { headSha, terminal: null }, events: [{ type: 'ci_failure', headSha }] });

function harness(config) {
  let state;
  const calls = [];
  const dispatcher = createAftercareDispatcher({
    actions: { async requestFix(input) { calls.push(input.headSha); } },
    store: { async load() { return state; }, async save(value) { state = structuredClone(value); } },
  });
  const red = async (headSha) => dispatcher.handle({ config, ...ciFailure(headSha) });
  return { red, calls, state: () => state };
}

test('CI fix rounds per PR default to two and the third red run stops with a named reason', async () => {
  assert.equal(CI_FIX_ROUND_CAP, 2);
  const pr = harness({ dispatchAftercareFixes: true });
  for (const sha of ['head-1', 'head-2', 'head-3']) await pr.red(sha);
  assert.deepEqual(pr.calls, ['head-1', 'head-2']);
  assert.equal(pr.state().fixRounds, 2);
  assert.equal(pr.state().waitReason, 'aftercare fix-round budget exhausted');
});

test('a configured maxFixRounds replaces the default cap', async () => {
  const pr = harness({ dispatchAftercareFixes: true, maxFixRounds: 1 });
  await pr.red('head-1');
  await pr.red('head-2');
  assert.deepEqual(pr.calls, ['head-1']);
  assert.equal(pr.state().waitReason, 'aftercare fix-round budget exhausted');
});

test('CI red runs within the cap are not held back', async () => {
  const pr = harness({ dispatchAftercareFixes: true });
  await pr.red('head-1');
  await pr.red('head-2');
  assert.deepEqual(pr.calls, ['head-1', 'head-2']);
  assert.equal(pr.state().waitReason, null);
});
