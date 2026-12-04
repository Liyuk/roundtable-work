import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADAPTERS, createAdapterLauncher } from '../../runtime/lib/agent-adapter.mjs';
import { createSessionStore } from '../../runtime/lib/session-store.mjs';

const { pi, codex } = ADAPTERS;
const THREAD = '0b8e2c4a-1f3d-4e6b-9a7c-2d5f8e1b3c90';
const fixture = (name) => readFile(new URL(`../fixtures/codex/${name}`, import.meta.url), 'utf8');
const withDir = (fn) => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt710-contract-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

// Fake spawn: records command, args and options; emits `stdout` and `stderr`, then exits 0 (exit, then close).
function recorder(stdout = '', stderr = '') {
  const calls = [];
  const spawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.stderr.emit('data', Buffer.from(stderr));
      child.emit('exit', 0);
      child.emit('close', 0);
    });
    return child;
  };
  return { calls, spawnFn };
}

test('pi args are session id, model, then prompt; resume is none unless requested, then unverified', () => {
  assert.deepEqual(pi.buildArgs({ prompt: 'P', sessionId: 's1', resume: false, model: 'model-x', workspace: '/w' }),
    { args: ['--session-id', 's1', '--model', 'model-x', '-p', 'P'], resume: 'none' });
  assert.equal(pi.buildArgs({ prompt: 'P', sessionId: 's1', resume: true, model: 'model-x', workspace: '/w' }).resume, 'unverified');
  assert.equal(pi.modelSelect, true);
  assert.equal(pi.resumeSupport, 'unverified');
});

test('codex new turn args are exact', () => {
  assert.deepEqual(codex.buildArgs({ prompt: 'P', sessionId: 's1', resume: false, model: 'model-x', workspace: '/w', threadId: null }),
    { args: ['exec', '-m', 'model-x', '-C', '/w', '-s', 'workspace-write', '--', 'P'], resume: 'none' });
  assert.equal(codex.modelSelect, true);
  assert.equal(codex.resumeSupport, 'unverified');
});

test('codex resume with unverified support yields new-turn args and resume unverified', () => {
  const out = codex.buildArgs({ prompt: 'P', sessionId: 's1', resume: true, model: 'model-x', workspace: '/w', threadId: THREAD });
  assert.deepEqual(out, { args: ['exec', '-m', 'model-x', '-C', '/w', '-s', 'workspace-write', '--', 'P'], resume: 'unverified' });
});

test('codex never receives the runtime sessionId in any branch', () => {
  for (const resume of [false, true]) {
    for (const threadId of [null, THREAD]) {
      const { args } = codex.buildArgs({ prompt: 'P', sessionId: 'RUNTIME-KEY', resume, model: 'm', workspace: '/w', threadId });
      assert.ok(!args.includes('RUNTIME-KEY'), `resume=${resume} threadId=${threadId}`);
    }
  }
});

test('codex parseThreadId reads thread.started, then the session header, else null', async () => {
  assert.equal(codex.parseThreadId(await fixture('thread-started.jsonl')), THREAD);
  assert.equal(codex.parseThreadId(await fixture('header.txt')), THREAD);
  assert.equal(codex.parseThreadId(await fixture('no-id.txt')), null);
});

test('launcher passes model and workspace to buildArgs and spawns with cwd equal to workspace', withDir(async (dir) => {
  const { calls, spawnFn } = recorder();
  const launch = createAdapterLauncher({ adapter: codex, command: 'codex-bin', spawnFn });
  assert.equal(await launch({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'model-x' }), 0);
  assert.deepEqual(calls[0].args, ['exec', '-m', 'model-x', '-C', dir, '-s', 'workspace-write', '--', 'P']);
  assert.equal(calls[0].options.cwd, dir);
}));

test('launcher stores the codex thread id from stderr and passes it on the next call', withDir(async (dir) => {
  const sessionStore = createSessionStore(join(dir, 'sessions'));
  const seen = [];
  const spy = { ...codex, buildArgs: (input) => { seen.push(input); return codex.buildArgs(input); } };
  const first = recorder('', await fixture('header.txt'));
  const launch1 = createAdapterLauncher({ adapter: spy, command: 'codex-bin', spawnFn: first.spawnFn, sessionStore });
  assert.equal(await launch1({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'model-x' }), 0);
  assert.equal(first.calls[0].options.stdio[2], 'pipe', 'stderr is piped so the thread id can be read');
  assert.equal(await sessionStore.get('codex', 's1'), THREAD);

  const second = recorder('');
  const launch2 = createAdapterLauncher({ adapter: spy, command: 'codex-bin', spawnFn: second.spawnFn, sessionStore });
  await launch2({ workspace: dir, sessionId: 's1', resume: true, prompt: 'Q', model: 'model-x' });
  assert.equal(seen[1].threadId, THREAD);
  assert.equal(seen[1].resume, true);
}));

test('launcher stores nothing when the output has no thread id', withDir(async (dir) => {
  const sessionStore = createSessionStore(join(dir, 'sessions'));
  const { spawnFn } = recorder('', await fixture('no-id.txt'));
  const launch = createAdapterLauncher({ adapter: codex, command: 'codex-bin', spawnFn, sessionStore });
  await launch({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'model-x' });
  assert.equal(await sessionStore.get('codex', 's1'), null);
}));

test('pi (no parseThreadId) keeps inherited stdio and passes no thread id', withDir(async (dir) => {
  const { calls, spawnFn } = recorder();
  const launch = createAdapterLauncher({ adapter: pi, command: 'pi-bin', spawnFn });
  await launch({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'model-x' });
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'inherit', 'inherit']);
}));

test('launcher rejects an empty model for a model-select harness before spawning', async () => {
  const { calls, spawnFn } = recorder();
  const launch = createAdapterLauncher({ adapter: pi, command: 'pi-bin', spawnFn });
  await assert.rejects(launch({ workspace: '/w', sessionId: 's1', resume: false, prompt: 'P', model: '' }), { message: 'model required for pi' });
  await assert.rejects(launch({ workspace: '/w', sessionId: 's1', resume: false, prompt: 'P' }), { message: 'model required for pi' });
  assert.equal(calls.length, 0);
});
