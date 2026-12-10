import test from 'node:test';
import assert from 'node:assert/strict';
import { loadE2eConfig } from '../../runtime/lib/pipeline.mjs';

test('the e2e config file is default off: no command', async () => {
  assert.equal((await loadE2eConfig()).e2e.command, null);
});
