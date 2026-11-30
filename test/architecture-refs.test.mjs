import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkArchitectureRefs, githubIssueExists } from '../scripts/check-architecture-refs.mjs';

// The reference check reads the module-status catalog of docs/architecture.md: every code path must exist in the tree
// and every issue must exist. Issue lookups are injected here, so the tests never reach the network.

const root = fileURLToPath(new URL('..', import.meta.url));
const doc = readFileSync(join(root, 'docs', 'architecture.md'), 'utf8');
const allIssuesExist = async () => true;

function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `"${from}" must occur once in the catalog`);
  return text.replace(from, to);
}

test('a valid catalog has no problems', async () => {
  assert.deepEqual(await checkArchitectureRefs({ doc, root, issueExists: allIssuesExist }), []);
});

test('a code path that is not in the tree is reported with its module', async () => {
  const stale = replaceOnce(doc, '"code": ["runtime/lib/outbox.mjs", ', '"code": ["runtime/lib/no-such-module.mjs", ');
  const problems = await checkArchitectureRefs({ doc: stale, root, issueExists: allIssuesExist });
  assert.deepEqual(problems, ['outbox: missing file runtime/lib/no-such-module.mjs']);
});

test('an issue that does not exist is reported with its module', async () => {
  const problems = await checkArchitectureRefs({ doc, root, issueExists: async (n) => n !== 377 });
  assert.deepEqual(problems, ['daemon: issue #377 does not exist']);
});

test('an issue lookup is made once per distinct issue number', async () => {
  const asked = [];
  await checkArchitectureRefs({ doc, root, issueExists: async (n) => { asked.push(n); return true; } });
  assert.equal(asked.length, new Set(asked).size);
  assert.ok(asked.includes(377));
});

test('a catalog that cannot be parsed is an error, not a pass', async () => {
  await assert.rejects(checkArchitectureRefs({ doc: '# no catalog', root, issueExists: allIssuesExist }), /no rt:module-status block/);
});

const noWait = async () => {};
const reset = () => Object.assign(new TypeError('fetch failed'), { cause: new Error('other side closed') });
const reply = (status) => ({ status, ok: status >= 200 && status < 300 });

test('a network reset is retried and a later answer is used', async () => {
  let calls = 0;
  const fetchImpl = async () => (++calls === 1 ? Promise.reject(reset()) : reply(200));
  assert.equal(await githubIssueExists('o/r', 683, '', fetchImpl, noWait), true);
  assert.equal(calls, 2);
});

test('a persistent network failure throws after three attempts', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw reset(); };
  await assert.rejects(githubIssueExists('o/r', 683, '', fetchImpl, noWait), /fetch failed/);
  assert.equal(calls, 3);
});

test('an HTTP 500 is not retried and throws', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return reply(500); };
  await assert.rejects(githubIssueExists('o/r', 683, '', fetchImpl, noWait), /issue #683: GitHub answered 500/);
  assert.equal(calls, 1);
});

test('a 404 is false and a 2xx is true, without retry', async () => {
  let calls = 0;
  assert.equal(await githubIssueExists('o/r', 683, '', async () => { calls++; return reply(404); }, noWait), false);
  assert.equal(await githubIssueExists('o/r', 683, '', async () => { calls++; return reply(200); }, noWait), true);
  assert.equal(calls, 2);
});
