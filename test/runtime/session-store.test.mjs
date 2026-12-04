import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStore } from '../../runtime/lib/session-store.mjs';

const withDir = (fn) => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt710-store-'));
  try { await fn(join(dir, 'sessions')); } finally { await rm(dir, { recursive: true, force: true }); }
};

test('a missing file gives null for every session', withDir(async (dir) => {
  assert.equal(await createSessionStore(dir).get('codex', 's1'), null);
}));

test('round-trip: set then get returns the thread id, per harness file', withDir(async (dir) => {
  const store = createSessionStore(dir);
  await store.set('codex', 's1', 'thread-a');
  await store.set('codex', 's2', 'thread-b');
  assert.equal(await store.get('codex', 's1'), 'thread-a');
  assert.equal(await store.get('codex', 's2'), 'thread-b');
  assert.equal(await store.get('codex', 'unknown'), null);
  assert.equal(await store.get('pi', 's1'), null);
  assert.deepEqual(await readdir(dir), ['codex.json']);
}));

test('a write is atomic: the target is replaced by rename and no temp file remains', withDir(async (dir) => {
  const store = createSessionStore(dir);
  await store.set('codex', 's1', 'thread-a');
  await store.set('codex', 's1', 'thread-b');
  assert.deepEqual(await readdir(dir), ['codex.json']);
  assert.equal(await store.get('codex', 's1'), 'thread-b');
}));

test('a session id that is not a stored thread id reads as null', withDir(async (dir) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'codex.json'), JSON.stringify({ s1: 5 }));
  const store = createSessionStore(dir);
  assert.equal(await store.get('codex', 's1'), null);
  assert.equal(await store.get('codex', 'toString'), null);
}));
