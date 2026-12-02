import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { admission, selectIssues } from '../../runtime/lib/intake.mjs';
import { selectDirectoryRules, mentionedPaths } from '../../runtime/lib/directory-rules.mjs';
import { assembleRolePrompt } from '../../runtime/lib/role-prompt.mjs';

const complete = `## Goal\nAdd an admission gate.\n\n## Acceptance criteria\n- Run: \`node --test test/runtime/admission-gate.test.mjs\`; Expected: exit 0.\n\n## Out of scope\nGitHub writes.\n\n## Dependencies\nNone.\n\n## Size estimate\nChanged lines: 120\nFiles: 3`;
const issue = (body, extra = {}) => ({ number: 7, title: 'Gate', body, state: 'OPEN', author: { login: 'owner' }, labels: ['type:feature'], ...extra });

test('a complete ticket is admitted with no pr_only flag', () => {
  assert.deepEqual(admission(issue(complete)), { admitted: true, reasons: [], missing: [], needsHuman: false, source: 'body' });
});

test('a vague ticket with no goal or acceptance section is deferred with structured reasons and not selected', () => {
  const vague = issue('Make it better somehow.');
  const result = admission(vague);
  assert.equal(result.admitted, false);
  assert.equal(result.missing[0], 'goal');
  assert.ok(result.missing.includes('acceptance_command'));
  assert.ok(result.reasons.every(reason => reason.code === 'missing_field' || reason.code === 'size_unparseable'));
  const selected = selectIssues({ issues: [vague], owner: 'owner' });
  assert.deepEqual(selected.issues, []);
  assert.equal(selected.admission[0].id, '7');
  assert.equal(selected.admission[0].admitted, false);
  assert.deepEqual(selected.admission[0].reasons[0], { code: 'missing_field', field: 'goal' });
});

test('each high-risk label tags the admission result and the selected entry with pr_only', () => {
  for (const label of ['deploy', 'migration', 'secrets', 'auth']) {
    const tagged = issue(complete, { labels: ['type:feature', label] });
    assert.equal(admission(tagged).prOnly, true, label);
    const [entry] = selectIssues({ issues: [tagged], owner: 'owner' }).issues;
    assert.equal(entry.prOnly, true, label);
  }
});

test('a risk hint in the body tags pr_only, and a hint outside the risk line does not', () => {
  const risky = admission(issue(`${complete}\n\nRisk: touches migration scripts`));
  assert.equal(risky.admitted, true);
  assert.equal(risky.prOnly, true);
  assert.equal(admission(issue(`${complete}\n\nThe migration is discussed elsewhere.`)).prOnly, undefined);
  assert.equal(admission(issue(`${complete}\n\nrisk: low`)).prOnly, undefined);
});

test('normal issues carry no pr_only flag on the admission result or the selected entry', () => {
  const normal = issue(complete, { labels: ['type:feature', 'priority:p1'] });
  assert.equal('prOnly' in admission(normal), false);
  const [entry] = selectIssues({ issues: [normal], owner: 'owner' }).issues;
  assert.equal('prOnly' in entry, false);
});

test('a directory rule is selected only when a referenced path lies under its directory, in stable order', () => {
  const files = [
    { path: '.roundtable/rules/runtime/lib.md', text: 'LIB' },
    { path: '.roundtable/rules/test.md', text: 'TEST' },
    { path: '.roundtable/rules/runtime.md', text: 'RUNTIME' },
  ];
  assert.deepEqual(selectDirectoryRules(files, ['runtime/lib/intake.mjs', 'runtime/libx/a.mjs']), ['RUNTIME', 'LIB']);
  assert.deepEqual(selectDirectoryRules(files, ['docs/readme.md']), []);
  assert.deepEqual(selectDirectoryRules(files, ['test/runtime/x.test.mjs']), ['TEST']);
  assert.deepEqual(selectDirectoryRules(files, ['test/runtime/x.test.mjs', 'runtime/lib/a.mjs']), ['RUNTIME', 'LIB', 'TEST']);
});

test('mentionedPaths extracts path-like references from an issue body', () => {
  assert.deepEqual(mentionedPaths('Touch runtime/lib/intake.mjs and `docs/guide.md`.'), ['runtime/lib/intake.mjs', 'docs/guide.md']);
});

test('the chief prompt prefix is byte-identical when no directory rule matches', async () => {
  const chief = await readFile(new URL('../../.agents/skills/roundtable-work/prompts/roles/chief.md', import.meta.url), 'utf8');
  const ruleFiles = [{ path: '.roundtable/rules/docs.md', text: 'DOCS RULE' }];
  assert.equal(await assembleRolePrompt('chief'), chief);
  assert.equal(await assembleRolePrompt('chief', { ruleFiles, referencedPaths: ['runtime/lib/intake.mjs'] }), chief);
  assert.equal(await assembleRolePrompt('chief', { ruleFiles: [], referencedPaths: ['docs/a.md'] }), chief);
});

test('a matching directory rule is appended after the role prompt', async () => {
  const chief = await readFile(new URL('../../.agents/skills/roundtable-work/prompts/roles/chief.md', import.meta.url), 'utf8');
  const ruleFiles = [{ path: '.roundtable/rules/docs.md', text: 'DOCS RULE' }];
  assert.equal(await assembleRolePrompt('chief', { ruleFiles, referencedPaths: ['docs/a.md'] }), `${chief}\n\nDOCS RULE`);
});
