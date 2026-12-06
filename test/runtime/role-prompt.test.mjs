import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleRolePrompt, assembleRolePromptWithRecall } from '../../runtime/lib/role-prompt.mjs';

const PROMPT = 'You are the chief.\n\nRules here.\n';
const readFile = async () => PROMPT;
const ID = n => `00000000-0000-4000-8000-00000000000${n}`;
const precedent = (id, extra = {}) => ({ id, topic: 'merge', pathScope: 'runtime/lib', decision: 'squash', rationale: 'owner prefers squash merges', status: 'active', ...extra });
const RULE = { path: '.roundtable/rules/runtime/lib.md', text: 'Lib rule.' };

test('no precedents returns the original string, byte-identical, with and without directory rules', async () => {
  assert.equal(await assembleRolePrompt('chief', { readFile }), PROMPT);
  assert.equal(await assembleRolePrompt('chief', { readFile, precedents: [] }), PROMPT);
  const withRule = [PROMPT, RULE.text].join('\n\n');
  const opts = { readFile, ruleFiles: [RULE], referencedPaths: ['runtime/lib/a.mjs'] };
  assert.equal(await assembleRolePrompt('chief', opts), withRule);
  assert.equal(await assembleRolePrompt('chief', { ...opts, precedents: [precedent(ID(1), { topic: 'review', pathScope: 'scripts' })], topic: 'merge', touchedPaths: ['runtime/lib/a.mjs'] }), withRule);
});

test('a matching precedent is appended after the rule text and recalled IDs are returned', async () => {
  const { text, recalledIds } = await assembleRolePromptWithRecall('chief', { readFile, ruleFiles: [RULE], referencedPaths: ['runtime/lib/a.mjs'], precedents: [precedent(ID(1)), precedent(ID(2))], topic: 'merge', touchedPaths: ['runtime/lib/a.mjs'] });
  assert.deepEqual(recalledIds, [ID(1), ID(2)]);
  assert.ok(text.startsWith(`${PROMPT}\n\nLib rule.\n\nPrecedents (advisory; safety rules take precedence):\n`));
  assert.match(text, new RegExp(`\\[PREC-${ID(1)}\\] squash`));
  assert.match(text, new RegExp(`\\[PREC-${ID(2)}\\] squash`));
  assert.ok(text.endsWith('\n'));
});

test('assembleRolePrompt returns the string form of a matching precedent block', async () => {
  const text = await assembleRolePrompt('chief', { readFile, precedents: [precedent(ID(1))], topic: 'merge' });
  assert.ok(text.startsWith(`${PROMPT}\n\nPrecedents (advisory`));
  assert.match(text, new RegExp(`\\[PREC-${ID(1)}\\]`));
});

test('precedents matching nothing return no IDs and the unchanged prompt', async () => {
  const { text, recalledIds } = await assembleRolePromptWithRecall('chief', { readFile, precedents: [precedent(ID(1))], topic: 'review', touchedPaths: ['scripts/x.mjs'] });
  assert.equal(text, PROMPT);
  assert.deepEqual(recalledIds, []);
});
