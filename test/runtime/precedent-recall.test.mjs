import test from 'node:test';
import assert from 'node:assert/strict';
import { adoption, recallBlock, selectRecall } from '../../runtime/lib/precedent-recall.mjs';

const precedent = (id, extra = {}) => ({ id, topic: 'merge', pathScope: 'runtime/lib', decision: 'squash', rationale: 'owner prefers squash merges', status: 'active', ...extra });
const ID = n => `00000000-0000-4000-8000-00000000000${n}`;

test('selects precedents by touched path or by topic', () => {
  const pathHit = precedent(ID(1), { topic: 'review' });
  const topicHit = precedent(ID(2), { pathScope: 'scripts' });
  const miss = precedent(ID(3), { topic: 'review', pathScope: 'scripts' });
  const picked = selectRecall([pathHit, topicHit, miss], { touchedPaths: ['runtime/lib/x.mjs'], topic: 'merge' });
  assert.deepEqual(picked.map(item => item.id), [ID(1), ID(2)]);
  assert.deepEqual(selectRecall([precedent(ID(4), { pathScope: 'runtime/li' })], { touchedPaths: ['runtime/lib/x.mjs'], topic: 'x' }), []);
});

test('caps the selection at 3 precedents', () => {
  const many = [1, 2, 3, 4, 5].map(n => precedent(ID(n)));
  assert.equal(selectRecall(many, { touchedPaths: ['runtime/lib/a.mjs'], topic: 'merge' }).length, 3);
  assert.equal(recallBlock(many, { touchedPaths: ['runtime/lib/a.mjs'], topic: 'merge' }).recalledIds.length, 3);
});

test('caps the rendered block at 1500 characters', () => {
  const long = 'r'.repeat(1000);
  const items = [1, 2, 3].map(n => precedent(ID(n), { rationale: long }));
  const { block, recalledIds } = recallBlock(items, { touchedPaths: ['runtime/lib/a.mjs'], topic: 'merge' });
  assert.ok(block.length <= 1500);
  assert.deepEqual(recalledIds, [ID(1)]);
  assert.match(block, /\[PREC-00000000-0000-4000-8000-000000000001\]/);
});

test('no matching precedent yields an empty block, so the prefix stays byte-identical', () => {
  const prefix = 'You are the chief.\n\nRules here.\n';
  const { block, recalledIds } = recallBlock([precedent(ID(1), { topic: 'review', pathScope: 'scripts' })], { touchedPaths: ['runtime/lib/a.mjs'], topic: 'merge' });
  assert.equal(block, '');
  assert.deepEqual(recalledIds, []);
  assert.equal(`${prefix}${block}`, prefix);
});

test('a matching precedent renders a tagged block', () => {
  const { block, recalledIds } = recallBlock([precedent(ID(1))], { touchedPaths: [], topic: 'merge' });
  assert.deepEqual(recalledIds, [ID(1)]);
  assert.match(block, new RegExp(`- \\[PREC-${ID(1)}\\] squash: owner prefers squash merges`));
});

test('adoption separates recalled, cited, and overridden IDs', () => {
  const recalled = [ID(1), ID(2), ID(3)];
  const text = [
    `Followed [PREC-${ID(1)}] for the merge.`,
    `Overriding [PREC-${ID(2)}] because the gate failed.`,
    'No mention of the third one.',
  ].join('\n');
  assert.deepEqual(adoption(recalled, text), { recalledIds: recalled, citedIds: [ID(1), ID(2)], overriddenIds: [ID(2)] });
});

test('adoption ignores IDs that were not recalled and empty output', () => {
  assert.deepEqual(adoption([ID(1)], `[PREC-${ID(9)}] override`), { recalledIds: [ID(1)], citedIds: [], overriddenIds: [] });
  assert.deepEqual(adoption([ID(1)]), { recalledIds: [ID(1)], citedIds: [], overriddenIds: [] });
});
