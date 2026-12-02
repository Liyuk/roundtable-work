import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { intakeCycle, intakePollDue } from '../../runtime/lib/intake-cycle.mjs';
import { openInbox } from '../../runtime/lib/event-inbox.mjs';

// Fake adapter: counts its polls on a global, returns one keyword report twice (same source_event_id) and one noise report.
const FAKE = `export default {
  poll: async () => {
    globalThis.__intakePolls = (globalThis.__intakePolls ?? 0) + 1;
    return [
      { url: 'https://example.test/1', author: 'alice', text: 'roundtable intake works', time: '2026-01-01T00:00:00Z', source_event_id: 'c-1' },
      { url: 'https://example.test/1', author: 'alice', text: 'roundtable intake works', time: '2026-01-01T00:00:00Z', source_event_id: 'c-1' },
      { url: 'https://example.test/2', author: 'bob', text: 'unrelated noise', time: '2026-01-01T00:01:00Z', source_event_id: 'c-noise' },
    ];
  },
  parse: (payload) => [payload],
};
`;
const SOURCE = { name: 'fake', module: 'runtime/intake-adapters/fake.mjs', issue: 366, keywords: ['roundtable'] };
const CADENCE_MS = 60_000;

async function makeRepo({ sources, cadenceMs }) {
  const root = await mkdtemp(join(tmpdir(), 'intake-cycle-'));
  await mkdir(join(root, 'runtime', 'intake-adapters'), { recursive: true });
  await writeFile(join(root, 'runtime', 'intake-adapters', 'fake.mjs'), FAKE);
  await writeFile(join(root, 'runtime', 'intake-sources.config.json'), JSON.stringify({ sources, ...(cadenceMs === undefined ? {} : { cadenceMs }) }));
  globalThis.__intakePolls = 0;
  return root;
}

test('empty sources: the cycle neither polls nor writes the inbox, even with a cadence set', async () => {
  const root = await makeRepo({ sources: [], cadenceMs: CADENCE_MS });
  try {
    assert.equal(await intakeCycle({ root, lastPollAt: undefined, now: 1000 }), undefined);
    assert.equal(globalThis.__intakePolls, 0);
    assert.equal(existsSync(join(root, '.roundtable')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('no intake config file: the cycle is a no-op and returns lastPollAt unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'intake-cycle-'));
  globalThis.__intakePolls = 0;
  try {
    assert.equal(await intakeCycle({ root, lastPollAt: 1000, now: 1000 + CADENCE_MS }), 1000);
    assert.equal(globalThis.__intakePolls, 0);
    assert.equal(existsSync(join(root, '.roundtable')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cadence absent or 0 (default off): a configured source is not polled', async () => {
  for (const cadenceMs of [undefined, 0]) {
    const root = await makeRepo({ sources: [SOURCE], cadenceMs });
    try {
      assert.equal(await intakeCycle({ root, lastPollAt: undefined, now: 1000 }), undefined);
      assert.equal(globalThis.__intakePolls, 0);
      assert.equal(existsSync(join(root, '.roundtable')), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('one source and cadence enabled: the first cycle polls and accepts each event once', async () => {
  const root = await makeRepo({ sources: [SOURCE], cadenceMs: CADENCE_MS });
  try {
    assert.equal(await intakeCycle({ root, lastPollAt: undefined, now: 1000 }), 1000);
    assert.equal(globalThis.__intakePolls, 1);
    assert.deepEqual(openInbox(root).events().map((e) => e.source_event_id), ['c-1']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('within one cadence interval no poll runs; at the next interval the duplicate is not accepted again', async () => {
  const root = await makeRepo({ sources: [SOURCE], cadenceMs: CADENCE_MS });
  try {
    let lastPollAt = await intakeCycle({ root, lastPollAt: undefined, now: 1000 });
    lastPollAt = await intakeCycle({ root, lastPollAt, now: 1000 + CADENCE_MS - 1 });
    assert.equal(lastPollAt, 1000);
    assert.equal(globalThis.__intakePolls, 1);

    lastPollAt = await intakeCycle({ root, lastPollAt, now: 1000 + CADENCE_MS });
    assert.equal(lastPollAt, 1000 + CADENCE_MS);
    assert.equal(globalThis.__intakePolls, 2);
    assert.deepEqual(openInbox(root).events().map((e) => e.source_event_id), ['c-1']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('intakePollDue: due only when a source exists, cadence is enabled and the interval has elapsed', async () => {
  const root = await makeRepo({ sources: [SOURCE], cadenceMs: CADENCE_MS });
  try {
    assert.equal(intakePollDue({ root, lastPollAt: undefined, now: 5, cadenceMs: CADENCE_MS }), true);
    assert.equal(intakePollDue({ root, lastPollAt: 1000, now: 1000 + CADENCE_MS - 1, cadenceMs: CADENCE_MS }), false);
    assert.equal(intakePollDue({ root, lastPollAt: 1000, now: 1000 + CADENCE_MS, cadenceMs: CADENCE_MS }), true);
    assert.equal(intakePollDue({ root, lastPollAt: undefined, now: 5, cadenceMs: 0 }), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
