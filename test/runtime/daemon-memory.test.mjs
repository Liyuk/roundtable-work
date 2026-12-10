import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { openMemoryStore } from '../../runtime/lib/memory-store.mjs';

async function withDir(run) {
  const root = await mkdtemp(join(process.cwd(), 'rt386-test-'));
  try { return await run(join(root, 'state')); } finally { await rm(root, { recursive: true, force: true }); }
}

test('file store keeps rows across reopen and appends fetch log entries', async () => {
  await withDir(async (dir) => {
    const store = openMemoryStore({ dir });
    store.save({ layer: 2, role: 'developer', id: 'a', cue: 'first', lesson: 'x' });
    store.save({ layer: 2, role: 'developer', id: 'b', cue: 'second', lesson: 'y' });
    store.update('a', { status: 'kept' });
    store.remove('b');
    store.save({ layer: 2, role: 'developer', id: 'c', cue: 'third', lesson: 'z' });
    store.log.append({ layer: 2, id: 'a' });

    const reopened = openMemoryStore({ dir });
    assert.deepEqual(reopened.list().map((r) => r.id), ['a', 'c']);
    assert.equal(reopened.get('a').status, 'kept');
    assert.deepEqual(reopened.get('c'), { layer: 2, role: 'developer', id: 'c', cue: 'third', lesson: 'z' });
    assert.equal(reopened.get('missing'), undefined);
  });
});
