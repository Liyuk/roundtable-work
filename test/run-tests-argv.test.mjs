import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testArgv } from '../scripts/run-tests.mjs';

const runner = fileURLToPath(new URL('../scripts/run-tests.mjs', import.meta.url));

test('node --test argv is unchanged when RT_TEST_CONCURRENCY is unset or empty', () => {
  assert.deepEqual(testArgv({}), ['--test']);
  assert.deepEqual(testArgv({ RT_TEST_CONCURRENCY: '' }), ['--test']);
});

test('RT_TEST_CONCURRENCY=N passes --test-concurrency=N as a node option before --test', () => {
  assert.deepEqual(testArgv({ RT_TEST_CONCURRENCY: '2' }), ['--test-concurrency=2', '--test']);
});

test('invalid RT_TEST_CONCURRENCY values fail fast with a clear error', () => {
  for (const bad of ['0', '-1', 'abc', '1.5']) {
    const r = spawnSync(process.execPath, [runner], { encoding: 'utf8', env: { ...process.env, RT_TEST_CONCURRENCY: bad } });
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /RT_TEST_CONCURRENCY must be a positive integer/, bad);
  }
});
