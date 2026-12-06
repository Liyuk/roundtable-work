import test from 'node:test';
import assert from 'node:assert/strict';
import { runGates, closesLink, partOfLink } from '../../runtime/lib/gates.mjs';
import { hasOwnerRun } from '../../runtime/lib/owner-run.mjs';

// Gate 0 is the first gate after pr-link: a gate0 failure proves the pr-link check passed.
const linkResult = (pr, ownerRun) => runGates({
  issue: '806', head: 'abc1234', tree: 'tree-a', pr, ownerRun,
  state: { async get() { return undefined; }, async put() {} }, store: {},
  gates: { async gate0() { return { passed: false, reason: 'stop after pr-link' }; }, async reviewer() {} },
  ci: { async requiredGreen() { return true; } }, merge: { async squash() {} },
  github: { async getPullRequest() { return pr; } },
});

test('partOfLink matches Part of #N and not a longer number; closesLink still matches closing keywords', () => {
  assert.equal(partOfLink('Part of #806', 806), true);
  assert.equal(partOfLink('part of: #806.', 806), true);
  assert.equal(partOfLink('Part of #8060', 806), false);
  assert.equal(partOfLink('Closes #806', 806), false);
  assert.equal(closesLink('Closes #806', 806), true);
  assert.equal(closesLink('Part of #806', 806), false);
});

test('owner-run issues: a Part of PR passes pr-link', async () => {
  const r = await linkResult({ body: 'Part of #806', title: 'Some work' }, true);
  assert.equal(r.gate, 'gate0');
});

test('owner-run issues: a closing keyword in the body or the title fails pr-link', async () => {
  for (const pr of [{ body: 'Closes #806' }, { body: 'Part of #806 and Fixes #806', title: 'x' }, { body: 'Part of #806', title: 'Resolves #806 work' }, { body: 'no link' }]) {
    const r = await linkResult(pr, true);
    assert.equal(r.gate, 'pr-link', JSON.stringify(pr));
    assert.equal(r.hold, false);
  }
});

test('issues without owner-run items keep the Closes #N requirement', async () => {
  assert.equal((await linkResult({ body: 'Closes #806' }, false)).gate, 'gate0');
  assert.equal((await linkResult({ body: 'Part of #806' }, false)).gate, 'pr-link');
});

test('hasOwnerRun: rt:owner or rt:hold labels (names or objects), or an unchecked owner-run task line', () => {
  assert.equal(hasOwnerRun({ labels: ['rt:owner'] }), true);
  assert.equal(hasOwnerRun({ labels: [{ name: 'rt:hold' }] }), true);
  assert.equal(hasOwnerRun({ labels: ['type:feature'], body: 'x\n  * [ ] Rotate the key (owner-run)\n' }), true);
  assert.equal(hasOwnerRun({ labels: ['type:feature'], body: '- [x] Rotate the key (owner-run)' }), false);
  assert.equal(hasOwnerRun({ labels: ['type:feature'], body: '- [ ] Write docs' }), false);
  assert.equal(hasOwnerRun({ labels: ['rt:ready-to-merge'], body: '' }), false);
});
