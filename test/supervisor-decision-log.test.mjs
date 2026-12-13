import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { addProject, projectDir } from '../runtime/registry.ts';
import { executeSupervisorActions } from '../runtime/supervisor-control.ts';

function mockForge(issues) {
  const rows = new Map(issues.map((issue) => [issue.number, { ...issue, labels: [...issue.labels] }]));
  return {
    async listIssues() {
      return [...rows.values()].map((issue) => ({ ...issue, labels: [...issue.labels] }));
    },
    async removeLabels(num, labels) {
      const row = rows.get(num);
      if (row) row.labels = row.labels.filter((label) => !labels.includes(label));
    },
    async addLabels(num, labels) {
      const row = rows.get(num);
      if (row) {
        for (const label of labels) {
          if (!row.labels.includes(label)) row.labels.push(label);
        }
      }
    },
    async comment() {},
  };
}

function readDecisions(home, slug) {
  return readFileSync(join(projectDir(home, slug), 'state', 'decisions.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('executeSupervisorActions only logs resolve for self unblocks and still logs ask-owner for blocks', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-decision-log-'));
  try {
    const project = await addProject(home, {
      slug: 'acme__alpha',
      owner: 'acme',
      repo: 'alpha',
      checkout: home,
    });
    const forge = mockForge([
      { number: 101, title: 'Blocked issue', state: 'open', labels: ['rt:blocked'], body: '' },
      { number: 102, title: 'Ask issue', state: 'open', labels: ['rt:ask'], body: '' },
      { number: 103, title: 'Owner unblock', state: 'open', labels: ['rt:blocked'], body: '' },
      { number: 104, title: 'External unblock', state: 'open', labels: ['rt:blocked'], body: '' },
    ]);
    const t0 = Date.parse('2026-12-12T10:00:00.000Z');
    const t1 = Date.parse('2026-12-12T10:05:00.000Z');
    const t2 = Date.parse('2026-12-12T10:10:00.000Z');
    const t3 = Date.parse('2026-12-12T10:15:00.000Z');
    let idx = 0;
    const times = [t0, t1, t2, t3];

    await executeSupervisorActions(
      [
        { type: 'unblock', issue: 101, project: project.slug, reply: 'Retry after flake', by: 'self' },
        { type: 'block', issue: 102, project: project.slug, reply: 'Need owner choice', by: 'owner' },
        { type: 'unblock', issue: 103, project: project.slug, reply: 'Owner approved', by: 'owner' },
        { type: 'unblock', issue: 104, project: project.slug, reply: 'External fixed', by: 'external' },
      ],
      {
        home,
        now: () => times[Math.min(idx++, times.length - 1)],
        openForge: async () => forge,
      },
    );

    const rows = readDecisions(home, project.slug);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      v: 1,
      at: '2026-12-12T10:00:00.000Z',
      verdict: 'resolve',
      ref: '#101',
      reason: 'Retry after flake',
    });
    assert.deepEqual(rows[1], {
      v: 1,
      at: '2026-12-12T10:05:00.000Z',
      verdict: 'ask-owner',
      ref: '#102',
      reason: 'Need owner choice',
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions does not throw when state/decisions.jsonl cannot be appended', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-decision-log-err-'));
  try {
    const project = await addProject(home, {
      slug: 'acme__beta',
      owner: 'acme',
      repo: 'beta',
      checkout: home,
    });
    mkdirSync(join(projectDir(home, project.slug), 'state', 'decisions.jsonl'), { recursive: true });
    const forge = mockForge([
      { number: 201, title: 'Blocked issue', state: 'open', labels: ['rt:blocked'], body: '' },
    ]);

    await assert.doesNotReject(() =>
      executeSupervisorActions(
        [{ type: 'unblock', issue: 201, project: project.slug, reply: 'Proceed', by: 'self' }],
        {
          home,
          now: () => Date.parse('2026-12-12T12:00:00.000Z'),
          openForge: async () => forge,
        },
      ),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
