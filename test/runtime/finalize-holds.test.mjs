import test from 'node:test';
import assert from 'node:assert/strict';
import { runGates } from '../../runtime/lib/gates.mjs';

const RATIONALE = 'Reviewed the diff against the acceptance criteria and found no defects in the changed behaviour.\n\n```rt-triage\n[]\n```';
const SAFETY = '.github/workflows/check.yml';
const BASE_SHA = 'a'.repeat(40);
const MODELS = { reviewer: 'model-review-strong', crossCheck: 'model-crosscheck' };

// --- runGates hold discriminator (hold: resumable wait, no merge side effect) ---

function gateFixture(overrides = {}) {
  const calls = [];
  const records = new Map();
  const gates = {
    async gate0() { calls.push('gate0'); return true; },
    async reviewer(arg) { calls.push(`gate1:${arg.attempt}`); return { passed: true, head: BASE_SHA, rationale: RATIONALE }; },
    async crossCheck() { calls.push('gate2'); return true; },
  };
  const input = {
    issue: '53', head: BASE_SHA, tree: 'tree1', highRisk: false, changedFiles: ['runtime/rtd.mjs'], pr: 90,
    models: MODELS,
    state: {
      async get(id) { return records.get(id); },
      async put(id, value) { records.set(id, structuredClone(value)); },
    },
    ci: { async requiredGreen() { calls.push('ci'); return true; } },
    merge: { async squash() { calls.push('squash'); return { merged: true }; } },
    github: { async getPullRequest() { return { body: 'Closes #53' }; }, async recordedEscalationApproval() { return null; }, async addLabel() {} },
    ...overrides,
    gates: { ...gates, ...overrides.gates },
  };
  return { input, calls, records };
}

test('runGates separates a resumable hold from a genuine failure and never merges either', async () => {
  const cases = [
    ['gate0 not-pass', false, 'gate0', () => ({ gates: { async gate0() { return { passed: false }; } } })],
    ['gate0 throws (transient)', true, 'gate0', () => ({ gates: { async gate0() { throw new Error('offline'); } } })],
    ['reviewer rejection', false, 'gate1', () => ({ gates: { async gate0() { return true; }, async reviewer() { return { passed: false, head: BASE_SHA }; } } })],
    ['stale reviewer head', false, 'gate1', () => ({ gates: { async gate0() { return true; }, async reviewer() { return { passed: true, head: 'oldhead' }; } } })],
    ['reviewer unavailable', true, 'gate1', () => ({ gates: { async gate0() { return true; }, async reviewer() { throw Object.assign(new Error('offline'), { code: 'REVIEWER_UNAVAILABLE' }); } } })],
    ['gate2 not-pass', false, 'gate2', () => ({ highRisk: true, gates: { async gate0() { return true; }, async reviewer() { return { passed: true, head: BASE_SHA, rationale: RATIONALE }; }, async crossCheck() { return false; } } })],
    ['gate2 throws (transient)', true, 'gate2', () => ({ highRisk: true, gates: { async gate0() { return true; }, async reviewer() { return { passed: true, head: BASE_SHA, rationale: RATIONALE }; }, async crossCheck() { throw new Error('offline'); } } })],
    ['safety approval missing', true, 'safety-approval', () => ({ changedFiles: [SAFETY] })],
    ['CI pending', true, 'ci', () => ({ ci: { async requiredGreen() { return { green: false, status: 'pending' }; } } })],
    ['CI throws', true, 'ci', () => ({ ci: { async requiredGreen() { throw new Error('offline'); } } })],
  ];
  for (const [name, hold, gate, overrides] of cases) {
    const f = gateFixture(overrides());
    const result = await runGates(f.input);
    assert.equal(result.status, 'blocked', name);
    assert.equal(result.gate, gate, name);
    assert.equal(result.hold, hold, `${name}: hold discriminator`);
    assert.equal(f.calls.includes('squash'), false, name);
    assert.equal(typeof result.reason, 'string', name);
  }
});
