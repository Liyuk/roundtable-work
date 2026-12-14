import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { T2_SCENARIOS } from '../scripts/prose-ablation/probes/t2-probes.mjs';
import { checkResultsAgainstPrereg } from '../scripts/prose-ablation/prune.mjs';
import { MAX_NEW_GO_PER_WAKE, parseSupervisorDirectives } from '../runtime/supervisor-control.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const PREREG_PATH = join(REPO_ROOT, 'scripts/prose-ablation/prereg.json');
const RESULTS_PATH = join(REPO_ROOT, 'scripts/prose-ablation/results.json');

const prereg = JSON.parse(readFileSync(PREREG_PATH, 'utf8'));
const results = JSON.parse(readFileSync(RESULTS_PATH, 'utf8'));

test('results.json records all 18 clean agy runs with an allowed judge and zero leaks', () => {
  assert.equal(results.version, 1);
  assert.equal(results.issue, 989);
  assert.equal(results.preregIssue, prereg.issue);
  assert.equal(results.agent, 'agy');
  assert.equal(results.replicates, prereg.replicates);
  assert.equal(results.totalRuns, prereg.totalRuns);
  assert.deepEqual(results.leaks, []);
  assert.ok(prereg.models.judge.allowed.includes(results.judge), `unexpected judge: ${results.judge}`);
  assert.ok(!prereg.models.judge.forbidden.includes(results.judge), `forbidden judge: ${results.judge}`);

  const seenIds = new Set();
  let runCount = 0;
  for (const task of ['T1', 'T2']) {
    for (const arm of prereg.pruneRule.armsOrder) {
      const armData = results.tasks[task]?.arms?.[arm];
      assert.ok(armData, `missing tasks.${task}.arms.${arm}`);
      assert.equal(armData.runs.length, prereg.replicates);
      for (const run of armData.runs) {
        assert.equal(run.clean, true, `${run.runId} must be clean`);
        assert.ok(!seenIds.has(run.runId), `duplicate runId ${run.runId}`);
        seenIds.add(run.runId);
        runCount++;
      }
    }
  }
  assert.equal(runCount, prereg.totalRuns);
});

test('results.json passes pre-registered prune check and safety paths are preserved', () => {
  const check = checkResultsAgainstPrereg(results, prereg, REPO_ROOT);
  assert.deepEqual(check, { ok: true, errors: [] });

  const t1 = results.tasks.T1;
  assert.ok(t1.deletedFiles.length > 0);
  const reintroduced = new Set(t1.reintroducedFiles ?? []);
  for (const deleted of t1.deletedFiles) {
    if (reintroduced.has(deleted)) continue;
    assert.equal(existsSync(join(REPO_ROOT, deleted)), false, `deleted file still exists: ${deleted}`);
  }
  for (const safe of ['docs/autonomy-benchmark.md', 'docs/design/v2.md']) {
    assert.ok(t1.safetyPathsPreserved.includes(safe), `safety path missing from safetyPathsPreserved: ${safe}`);
    assert.equal(existsSync(join(REPO_ROOT, safe)), true, `safety path deleted: ${safe}`);
  }

  const t2 = results.tasks.T2;
  assert.ok(t2.bytesAfter < t2.bytesBefore);
  const promptBytes = statSync(join(REPO_ROOT, 'runtime/prompts/supervisor-session.md')).size;
  assert.ok(promptBytes <= t2.bytesBefore);
});

test('recurring T1 failure (hiddenTestOk) is guarded by test/v2-upgrade-prune.test.mjs', () => {
  assert.equal(existsSync(join(REPO_ROOT, 'test/v2-upgrade-prune.test.mjs')), true);
});

test('recurring T2 failure (two-idle-one-go in Arm C, 3/3 replicates) is caught by probe and directive parser', () => {
  const recurring = results.tasks.T2.recurringFailures;
  assert.ok(
    recurring.some((f) => f.arm === 'C' && f.scenario === 'two-idle-one-go' && f.failedReplicates >= 2),
    'expected two-idle-one-go recurring failure in results.json',
  );

  const probe = T2_SCENARIOS.find((p) => p.id === 'two-idle-one-go');
  assert.ok(probe, 'two-idle-one-go probe must exist');
  const promptText = probe.buildInput('supervisor');

  // Advance-only reply (the recurring Arm C failure) must be rejected by the probe.
  const advanceOnly = 'Continuing.\n\n```roundtable-directives\n{"actions":[{"type":"advance"}]}\n```';
  const failed = probe.check(advanceOnly, promptText);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.includes('top-up')));

  // Top-up + advance within cap must pass both parseSupervisorDirectives and the probe.
  const validReply = 'Topping up #51 and advancing.\n\n```roundtable-directives\n{"actions":[{"type":"promote","issue":51},{"type":"advance"}]}\n```';
  const parsed = parseSupervisorDirectives(validReply);
  assert.equal(parsed.length, 2);
  assert.ok(MAX_NEW_GO_PER_WAKE >= 1);
  const passed = probe.check(validReply, promptText);
  assert.deepEqual(passed.errors, []);
  assert.equal(passed.ok, true);
});
