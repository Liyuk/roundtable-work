import test from 'node:test';
import assert from 'node:assert/strict';
import { STAGES, LEGACY_STAGE_ALIASES, resolveStage, POLICY } from '../../runtime/lib/gate-policy.mjs';

test('1. canonical stage identifiers', () => {
  assert.deepEqual({ ...STAGES }, { LOCAL_CHECKS: 'local_checks', CODE_REVIEW: 'code_review', RISK_REVIEW: 'risk_review' });
});

test('2. every legacy alias resolves to its canonical stage', () => {
  assert.deepEqual({ ...LEGACY_STAGE_ALIASES }, { gate0: 'local_checks', gate1: 'code_review', gate2: 'risk_review' });
  for (const [alias, stage] of Object.entries(LEGACY_STAGE_ALIASES)) assert.equal(resolveStage(alias), stage);
});

test('3. resolveStage accepts canonical names and returns null for anything else', () => {
  for (const stage of Object.values(STAGES)) assert.equal(resolveStage(stage), stage);
  for (const input of ['Gate 0', 'GATE1', 'gate3', '', 'constructor', '__proto__', undefined, null, 0]) {
    assert.equal(resolveStage(input), null, String(input));
  }
});

test('4. POLICY default values', () => {
  assert.deepEqual({ ...POLICY }, { MAX_CI_RERUNS: 2, MAX_APPROVAL_READS: 3, MIN_RATIONALE_LENGTH: 40 });
});

test('5. POLICY and LEGACY_STAGE_ALIASES are frozen', () => {
  assert.equal(Object.isFrozen(POLICY), true);
  assert.equal(Object.isFrozen(LEGACY_STAGE_ALIASES), true);
  assert.equal(Object.isFrozen(STAGES), true);
});
