import test from 'node:test';
import assert from 'node:assert/strict';
import { planGateEnabled } from '../../runtime/lib/pipeline.mjs';

test('the plan gate is default off in the config file', async () => {
  assert.equal(await planGateEnabled(), false);
});
