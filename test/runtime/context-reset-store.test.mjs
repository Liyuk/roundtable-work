import test from 'node:test';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { maybeResetSession } from '../../runtime/lib/context-reset-store.mjs';
import { DEFAULT_RESET, buildHandoff } from '../../runtime/lib/context-reset.mjs';

const handoff = buildHandoff({
  goal: 'ship #737',
  completed: ['pure module'],
  verifiedFacts: ['tests green'],
  openBlockers: ['store missing'],
  touchedFiles: ['runtime/lib/context-reset.mjs'],
  nextStep: 'write store',
});

const newRoot = async (t, name) => {
  const workRoot = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  return workRoot;
};

test('below both thresholds writes nothing and creates no state directory', async (t) => {
  const workRoot = await newRoot(t, 'rt-reset-none-');
  const result = await maybeResetSession(workRoot, '737', { turns: 11, contextTokens: 10, config: DEFAULT_RESET, handoff, priorTurns: 11 });
  assert.deepEqual(result, { reset: false });
  assert.equal(existsSync(join(workRoot, 'state')), false);
});

test('turn threshold writes the handoff and one context_reset line with matching handoffBytes', async (t) => {
  const workRoot = await newRoot(t, 'rt-reset-turns-');
  const result = await maybeResetSession(workRoot, '737', { turns: 12, contextTokens: 10, config: DEFAULT_RESET, handoff, priorTurns: 12, basePrompt: 'BASE' });
  const file = join(workRoot, 'state', 'handoff', '737.md');
  const { size } = await stat(file);
  assert.equal(result.reset, true);
  assert.equal(result.reason, 'turns');
  assert.equal(result.handoffBytes, size);
  assert.equal(result.seed, `BASE\n\n${await readFile(file, 'utf8')}`);
  const lines = (await readFile(join(workRoot, 'state', 'context-resets', '737.jsonl'), 'utf8')).trim().split('\n');
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ type: 'context_reset', reason: 'turns', priorTurns: 12, handoffBytes: size }]);
});

test('token threshold gives reason tokens', async (t) => {
  const workRoot = await newRoot(t, 'rt-reset-tokens-');
  const result = await maybeResetSession(workRoot, '737', { turns: 1, contextTokens: 60000, config: DEFAULT_RESET, handoff, priorTurns: 1 });
  assert.equal(result.reason, 'tokens');
  const [line] = (await readFile(join(workRoot, 'state', 'context-resets', '737.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(JSON.parse(line).reason, 'tokens');
});

test('a second reset appends a second line and keeps the first', async (t) => {
  const workRoot = await newRoot(t, 'rt-reset-twice-');
  const args = { turns: 12, contextTokens: 0, config: DEFAULT_RESET, handoff, priorTurns: 12 };
  await maybeResetSession(workRoot, '737', args);
  const first = await readFile(join(workRoot, 'state', 'context-resets', '737.jsonl'), 'utf8');
  await maybeResetSession(workRoot, '737', { ...args, priorTurns: 13 });
  const second = await readFile(join(workRoot, 'state', 'context-resets', '737.jsonl'), 'utf8');
  assert.equal(second.startsWith(first), true);
  assert.equal(second.trim().split('\n').length, 2);
  assert.equal(JSON.parse(second.trim().split('\n')[1]).priorTurns, 13);
});

test('an unsafe issue id throws', async (t) => {
  const workRoot = await newRoot(t, 'rt-reset-unsafe-');
  await assert.rejects(maybeResetSession(workRoot, '../x', { turns: 12, contextTokens: 0, config: DEFAULT_RESET, handoff, priorTurns: 12 }), /Unsafe id/);
});

test('the handoff file contains all six handoff fields', async (t) => {
  const workRoot = await newRoot(t, 'rt-reset-fields-');
  await maybeResetSession(workRoot, '737', { turns: 12, contextTokens: 0, config: DEFAULT_RESET, handoff, priorTurns: 12 });
  const text = await readFile(join(workRoot, 'state', 'handoff', '737.md'), 'utf8');
  for (const value of ['ship #737', 'pure module', 'tests green', 'store missing', 'runtime/lib/context-reset.mjs', 'write store']) {
    assert.match(text, new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});
