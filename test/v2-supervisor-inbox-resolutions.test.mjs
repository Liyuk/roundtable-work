import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyInboxResolutions,
  createInMemorySupervisorInbox,
} from '../runtime/supervisor-inbox.ts';

function mockForge(initialIssues) {
  const issues = initialIssues.map((row) => ({ ...row, labels: [...row.labels] }));
  const removed = [];
  const added = [];
  const comments = [];
  return {
    issues,
    removed,
    added,
    comments,
    forge: {
      async listIssues() {
        return issues.map((row) => ({ ...row, labels: [...row.labels] }));
      },
      async removeLabels(issue, labels) {
        removed.push({ issue, labels });
        const row = issues.find((item) => item.number === issue);
        if (row) row.labels = row.labels.filter((l) => !labels.includes(l));
      },
      async addLabels(issue, labels) {
        added.push({ issue, labels });
        const row = issues.find((item) => item.number === issue);
        if (row) row.labels = [...row.labels, ...labels];
      },
      async comment(issue, body) {
        comments.push({ issue, body });
      },
    },
  };
}

test('applyInboxResolutions emits ss:blocked and strips both ss:* and legacy rt:* labels on block', async () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const n1 = inbox.enqueue({ kind: 'ask', issue: 10, slug: 'acme__widget', reason: 'Need input' });
  inbox.reply(n1.id, { by: 'owner', reply: 'Hold on this', action: 'block' });
  const n2 = inbox.enqueue({ kind: 'ask', issue: 11, slug: 'acme__widget', reason: 'Legacy ask' });
  inbox.reply(n2.id, { by: 'owner', reply: 'Block legacy', action: 'block' });

  const mock = mockForge([
    { number: 10, title: 'SS issue', state: 'open', labels: ['ss:ask', 'ss:wip', 'ss:go', 'type:bug'], body: '' },
    { number: 11, title: 'Legacy issue', state: 'open', labels: ['rt:ask', 'rt:wip', 'rt:go', 'ss:ask'], body: '' },
  ]);

  const result = await applyInboxResolutions({ inbox, forge: mock.forge, slug: 'acme__widget', now });
  assert.deepEqual(result, { resumed: [], blocked: [10, 11] });
  assert.deepEqual(mock.issues[0].labels, ['type:bug', 'ss:blocked']);
  assert.deepEqual(mock.issues[1].labels, ['ss:blocked']);
  assert.deepEqual(mock.added, [
    { issue: 10, labels: ['ss:blocked'] },
    { issue: 11, labels: ['ss:blocked'] },
  ]);
  assert.equal(mock.comments.length, 2);
});

test('applyInboxResolutions emits ss:go and strips both ss:* and legacy rt:* labels on resume', async () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const n1 = inbox.enqueue({ kind: 'block', issue: 20, slug: 'acme__widget', reason: 'Blocked' });
  inbox.reply(n1.id, { by: 'owner', reply: 'Proceed', action: 'resume' });
  const n2 = inbox.enqueue({ kind: 'ask', issue: 21, slug: 'acme__widget', reason: 'Legacy blocked' });
  inbox.reply(n2.id, { by: 'owner', reply: 'Resume legacy', action: 'resume' });

  const mock = mockForge([
    { number: 20, title: 'SS blocked', state: 'open', labels: ['ss:blocked', 'ss:ask', 'enhancement'], body: '' },
    { number: 21, title: 'Legacy blocked', state: 'open', labels: ['rt:blocked', 'rt:ask', 'ss:blocked'], body: '' },
  ]);

  const result = await applyInboxResolutions({ inbox, forge: mock.forge, slug: 'acme__widget', now });
  assert.deepEqual(result, { resumed: [20, 21], blocked: [] });
  assert.deepEqual(mock.issues[0].labels, ['enhancement', 'ss:go']);
  assert.deepEqual(mock.issues[1].labels, ['ss:go']);
  assert.deepEqual(mock.added, [
    { issue: 20, labels: ['ss:go'] },
    { issue: 21, labels: ['ss:go'] },
  ]);
  assert.equal(mock.comments.length, 2);
});
