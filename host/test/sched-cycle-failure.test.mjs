// Scheduler cycle failures (#813): 5 consecutive raising cycles alert once and exit 4. The checks live in sched_cycle_failure_test.py.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'sched_cycle_failure_test.py');

test('rt-sched: 5 consecutive failing cycles run the cycle-failing alert once and exit 4; action threshold is 5', () => {
  const r = spawnSync('python3', [script], { encoding: 'utf8', timeout: 180_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(r.status, 0, r.stderr || r.stdout);
});
