import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { collectStatus, formatStatus } from '../../runtime/lib/status.mjs';

test('status keeps one field set in text and JSON and remains read-only across calls', async () => {
  const root = await mkdtemp(join(process.cwd(), 'rt-status-'));
  try {
    const stateDir = join(root, 'state');
    const rtDir = join(root, '.roundtable', 'state');
    const before = JSON.stringify({ root: 'synthetic' });
    await Promise.all([mkdir(stateDir), mkdir(rtDir, { recursive: true })]);
    const statePath = join(stateDir, '41.json');
    const initialState = JSON.stringify({ id: '41', status: 'working', phase: 'reviewing', heartbeatAt: 1794556800000,
      attempts: { developer: 1, reviewerUnavailable: 2, wakes: 3 }, lease: { owner: 'worker', expiresAt: 1794556860000 },
      gateRecord: { passed: ['gate0', 'gate1'], head: 'abc', tree: 'tree' }, lastEvent: { type: 'waiting_external', at: 1794556800000, detail: 'CI pending' } });
    await writeFile(statePath, initialState);
    await writeFile(join(rtDir, 'merges.log'), `${JSON.stringify({ issue: 39, pr: 12, at: 1794556700000 })}\n`);
    const initialMerges = await readFile(join(rtDir, 'merges.log'), 'utf8');
    const writes = [];
    const githubReader = {
      async listIssues() { return [{ number: 41, title: 'Synthetic task', labels: ['rt:running'], state: 'OPEN', updatedAt: '2026-11-13T00:00:00Z' }]; },
      async addLabel() { writes.push('addLabel'); },
    };
    const sources = {
      async github() { const issues = await githubReader.listIssues(); return { issues, queue: ['41'], quotaWait: null }; },
    };
    const first = await collectStatus({ workRoot: root, sources, now: () => 1794556800000 });
    const second = await collectStatus({ workRoot: root, sources, now: () => 1794556800000 });
    const json = JSON.parse(JSON.stringify(first));
    const text = formatStatus(second);
    assert.deepEqual(Object.keys(first), Object.keys(second));
    for (const key of Object.keys(json)) assert.match(text, new RegExp(key));
    assert.equal(first.generatedAt, '2026-11-13T08:00:00.000Z');
    assert.equal(first.active.issue, '41');
    assert.equal(first.issues[0].stage, 'reviewing');
    assert.equal(first.issues[0].gates.review.result, 'passed');
    assert.equal(first.quotaWait, null);
    assert.equal(first.local.available, true);
    assert.equal(first.remote.status, 'refreshed');
    assert.equal(first.local.status, 'available');
    assert.match(first.generatedAt, /Z$/);
    assert.equal(await readFile(statePath, 'utf8'), initialState);
    assert.equal(await readFile(join(rtDir, 'merges.log'), 'utf8'), initialMerges);
    assert.deepEqual(writes, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('status preserves local details when GitHub fails and preserves GitHub details when local state is missing', async () => {
  const root = await mkdtemp(join(process.cwd(), 'rt-status-partial-'));
  try {
    await mkdir(join(root, 'state'));
    const remoteFailure = await collectStatus({ workRoot: root, sources: { async github() { throw new Error('offline'); } }, now: () => 0 });
    assert.equal(remoteFailure.remote.refreshed, false);
    assert.equal(remoteFailure.remote.status, 'not refreshed');
    assert.equal(remoteFailure.remote.error, 'snapshot source could not be read');
    assert.equal(remoteFailure.local.available, true);
    assert.deepEqual(remoteFailure.queue, { count: null, issueIds: null });
    const localFailure = await collectStatus({ workRoot: join(root, 'missing'), sources: { async github() { return { issues: [{ number: 7, title: 'Synthetic', labels: [], state: 'OPEN' }], queue: ['7'] }; }, async local() { throw new Error('missing snapshot'); } }, now: () => 0 });
    assert.equal(localFailure.remote.refreshed, true);
    assert.equal(localFailure.local.available, false);
    assert.equal(localFailure.local.status, 'no local snapshot');
    assert.equal(localFailure.issues[0].id, '7');
  } finally { await rm(root, { recursive: true, force: true }); }
});
