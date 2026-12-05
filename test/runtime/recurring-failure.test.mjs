import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recurringFailures, failureProposal, inPlacePaths, fileRecurringFailures } from '../../runtime/lib/recurring-failure.mjs';

const NOW = Date.parse('2026-11-15T12:00:00Z') / 1000;
const DAY = 86_400;
const rec = (signature, daysAgo, issue = null) => ({ source: 'gate', signature, issue, at: NOW - daysAgo * DAY });
const goals = { selfReview: { maxPerDay: 3, maxOpen: 5 } };

const denyDir = await mkdtemp(join(tmpdir(), 'rt-recurring-'));
after(() => rm(denyDir, { recursive: true, force: true }));
const denylistBytes = Buffer.from('[]');
const denylistPath = join(denyDir, 'names.json');
await writeFile(denylistPath, denylistBytes);
const hygiene = {
  denylistPath,
  repoRoot: fileURLToPath(new URL('../../', import.meta.url)),
  expectedSha256: createHash('sha256').update(denylistBytes).digest('hex'),
};

function fakeClient(open = []) {
  const issues = [...open];
  const comments = [];
  let next = 200;
  return {
    issues, comments,
    listOpen: async () => issues,
    createLabel: async () => {},
    createIssue: async (title, body) => {
      const number = next++;
      issues.push({ number, title, body, labels: [] });
      return { number };
    },
    addLabel: async (n, label) => { issues.find((i) => i.number === n).labels.push(label); },
    createComment: async (n, body) => { comments.push({ n, body }); },
  };
}

test('three occurrences within 7 d make one proposal with evidence, Fingerprint and Bench lines', () => {
  const records = [rec('gate:lint', 1, 7), rec('gate:lint', 2, 8), rec('gate:lint', 3)];
  const groups = recurringFailures(records, NOW);
  assert.equal(groups.length, 1);
  const p = failureProposal(groups[0]);
  assert.match(p.body, /^## Evidence$/m);
  assert.match(p.body, /^Fingerprint: [0-9a-f]{12}$/m);
  assert.match(p.body, /^Bench: I3 0\/7 -> >=20% \(level 0 -> 1\) within 7 d$/m);
  assert.match(p.body, /#7/);
  assert.match(p.body, /pull request with a structural fix/);
});

test('two occurrences produce none and occurrences older than 7 d do not count', () => {
  assert.deepEqual(recurringFailures([rec('gate:lint', 1), rec('gate:lint', 2)], NOW), []);
  assert.deepEqual(recurringFailures([rec('gate:lint', 1), rec('gate:lint', 2), rec('gate:lint', 8)], NOW), []);
});

test('a fourth occurrence updates the same issue and opens no second one', async () => {
  const records = [rec('gate:lint', 1), rec('gate:lint', 2), rec('gate:lint', 3)];
  const client = fakeClient();
  const first = await fileRecurringFailures({ client, now: NOW, records, goals, filedToday: 0, hygiene });
  assert.equal(first[0].outcome, 'filed');
  assert.deepEqual(client.issues[0].labels, ['rt:self', 'source:self', 'type:bug', 'priority:p2']);
  const open = [{ ...client.issues[0], number: first[0].number }];
  const second = fakeClient(open);
  const again = await fileRecurringFailures({ client: second, now: NOW, records: [...records, rec('gate:lint', 0)], goals, filedToday: 0, hygiene });
  assert.deepEqual(again.map((r) => r.outcome), ['updated']);
  assert.equal(second.issues.length, 1);
  assert.equal(second.comments[0].n, first[0].number);
  assert.match(second.comments[0].body, /Recurred:/);
});

test('in-place policy, prompt and skill paths are refused in every case and extension variant', () => {
  const refused = ['host/POLICY.md', 'host/Policy.md', 'PROMPTS/chief.md', '.agents/Skills/x/SKILL.md', 'host/SKILL.md', 'skill.md', 'policy', 'host/chief-prompt.txt', 'host/system-prompt.txt', 'host/policy.md', 'host/chief-prompt.md', '.agents/skills/roundtable-work/SKILL.md', 'runtime/prompts/chief.md', 'runtime/lib/prompts.mjs', 'host/policy/chief.md', 'policy/chief.md', 'host/policies/x.md', 'runtime/policy/x.mjs'];
  assert.deepEqual(inPlacePaths(refused), refused);
});

test('code and test paths are accepted', () => {
  assert.deepEqual(inPlacePaths(['runtime/lib/recurring-failure.mjs', 'test/runtime/recurring-failure.test.mjs', 'docs/idle-sourcing.md']), []);
});

test('an upper-case in-place policy fix is refused end to end with no issue', async () => {
  const records = [rec('gate:lint', 1), rec('gate:lint', 2), rec('gate:lint', 3)];
  const client = fakeClient();
  const [result] = await fileRecurringFailures({ client, now: NOW, records, goals, filedToday: 0, hygiene, fixes: { 'gate:lint': ['host/POLICY.md'] } });
  assert.equal(result.outcome, 'refused');
  assert.equal(result.reason, 'outlet');
  assert.equal(client.issues.length, 0);
});

test('a recurrence comment with a home-directory path is refused and not posted', async () => {
  const records = [rec('gate:lint', 1), rec('gate:lint', 2), { ...rec('gate:lint', 3), source: '/' + 'Users' + '/x' }];
  const { fingerprint } = failureProposal({ signature: 'gate:lint', occurrences: records });
  const client = fakeClient([{ number: 9, body: `<!-- rt:fingerprint ${fingerprint} -->`, labels: [] }]);
  const [result] = await fileRecurringFailures({ client, now: NOW, records, goals, filedToday: 0, hygiene });
  assert.deepEqual(result, { fingerprint, outcome: 'refused', reason: 'hygiene' });
  assert.deepEqual(client.comments, []);
});

test('the daily and open caps apply to a new issue', async () => {
  const records = [rec('gate:lint', 1), rec('gate:lint', 2), rec('gate:lint', 3)];
  const [daily] = await fileRecurringFailures({ client: fakeClient(), now: NOW, records, goals, filedToday: 3, hygiene });
  assert.equal(daily.reason, 'daily-cap');
  const open = Array.from({ length: 5 }, (_, i) => ({ number: i + 1, body: '', labels: ['source:self'] }));
  const [capped] = await fileRecurringFailures({ client: fakeClient(open), now: NOW, records, goals, filedToday: 0, hygiene });
  assert.equal(capped.reason, 'open-cap');
});

test('an open rt:self issue counts toward the open cap, and one carrying both labels counts once', async () => {
  const records = [rec('gate:lint', 1), rec('gate:lint', 2), rec('gate:lint', 3)];
  const rtSelf = Array.from({ length: 5 }, (_, i) => ({ number: i + 1, body: '', labels: ['rt:self'] }));
  const [capped] = await fileRecurringFailures({ client: fakeClient(rtSelf), now: NOW, records, goals, filedToday: 0, hygiene });
  assert.equal(capped.reason, 'open-cap');
  const both = Array.from({ length: 4 }, (_, i) => ({ number: i + 1, body: '', labels: ['rt:self', 'source:self'] }));
  const [filed] = await fileRecurringFailures({ client: fakeClient(both), now: NOW, records, goals, filedToday: 0, hygiene });
  assert.equal(filed.outcome, 'filed');
});

test('a signature with a home-directory path or an IPv4 address is refused before any issue is filed', async () => {
  const records = (signature) => [rec(signature, 1), rec(signature, 2), rec(signature, 3)];
  const homePath = 'gate:' + '/' + 'Users' + '/x';
  const ipv4 = 'gate:' + ['8', '8', '8', '8'].join('.');
  for (const signature of [homePath, ipv4]) {
    const client = fakeClient();
    const [result] = await fileRecurringFailures({ client, now: NOW, records: records(signature), goals, filedToday: 0, hygiene });
    assert.equal(result.outcome, 'refused');
    assert.equal(result.reason, 'hygiene');
    assert.equal(client.issues.length, 0);
  }
});
