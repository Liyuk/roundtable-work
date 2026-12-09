import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertDispatchTarget,
  createAdapter,
  HARNESS_ROWS,
  ROLE_PROMPTS,
} from '../../runtime/pipeline.ts';

function validResult(overrides = {}) {
  return {
    runId: 'run-1',
    status: 'ok',
    verdict: 'pass',
    head: 'abc123',
    artifacts: [],
    evidence: [],
    usage: { input: 1, output: 2, parseOk: true },
    ...overrides,
  };
}

function makeSettings(harness, model = 'test-model') {
  return {
    version: 1,
    roles: {
      implementer: { mode: 'dispatch', harness, model },
      reviewer: { mode: 'dispatch', harness, model },
      fixer: { mode: 'dispatch', harness, model },
    },
    merge: {
      safetyPaths: ['docs/design/v2.md'],
    },
  };
}

async function makeWorktree() {
  const dir = await mkdtemp(join(tmpdir(), 'rt-adapter-rows-'));
  await mkdir(join(dir, '.roundtable'), { recursive: true });
  return dir;
}

function mockSpawn(handler) {
  return (command, args, options) => {
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const stderrListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: (event, fn) => { if (event === 'data') stderrListeners.push(fn); } },
      on(event, fn) {
        listeners[event]?.push(fn);
      },
      kill() {},
    };
    queueMicrotask(async () => {
      try {
        const result = await handler({
          command,
          args,
          options,
          emitStdout: (t) => stdoutListeners.forEach((fn) => fn(Buffer.from(t))),
          emitStderr: (t) => stderrListeners.forEach((fn) => fn(Buffer.from(t))),
        });
        for (const fn of listeners.close) fn(result.code ?? 0, null);
      } catch (err) {
        for (const fn of listeners.error) fn(err);
      }
    });
    return child;
  };
}

function defaultRequest(worktree, overrides = {}) {
  return {
    role: 'implementer',
    prompt: 'Issue prompt body',
    worktree,
    timeoutMs: 30_000,
    maxTurns: 4,
    write: true,
    ...overrides,
  };
}

test('HARNESS_ROWS defines grok, codex, claude-code, and pi', () => {
  for (const id of ['grok', 'codex', 'claude-code', 'pi']) {
    assert.ok(Object.hasOwn(HARNESS_ROWS, id), `missing harness row: ${id}`);
    assert.equal(typeof HARNESS_ROWS[id].command, 'string');
    assert.equal(typeof HARNESS_ROWS[id].buildArgs, 'function');
  }
});

test('codex row builds exec argv for writer and reviewer', async () => {
  const worktree = await makeWorktree();
  const captured = [];
  const spawn = mockSpawn(async (ctx) => {
    captured.push(ctx);
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: makeSettings('codex', 'gpt-5.4'),
    native: { run: async () => validResult() },
    spawn,
  });

  await adapter.run(defaultRequest(worktree, { role: 'implementer', write: true }));
  await adapter.run(defaultRequest(worktree, { role: 'reviewer', write: false }));

  assert.equal(captured[0].command, 'codex');
  assert.deepEqual(captured[0].args.slice(0, 8), [
    'exec', '--json', '-m', 'gpt-5.4', '-C', worktree, '-s', 'workspace-write',
  ]);
  assert.equal(captured[0].args[8], '--');
  assert.match(captured[0].args[9], /Issue prompt body/);
  assert.ok(captured[0].args[9].startsWith(ROLE_PROMPTS.implementer));

  assert.equal(captured[1].command, 'codex');
  assert.deepEqual(captured[1].args.slice(0, 8), [
    'exec', '--json', '-m', 'gpt-5.4', '-C', worktree, '-s', 'read-only',
  ]);
});

test('claude-code row builds claude argv for writer and reviewer', async () => {
  const worktree = await makeWorktree();
  const captured = [];
  const spawn = mockSpawn(async (ctx) => {
    captured.push(ctx);
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: makeSettings('claude-code', 'claude-sonnet'),
    native: { run: async () => validResult() },
    spawn,
  });

  await adapter.run(defaultRequest(worktree, { role: 'implementer', write: true }));
  await adapter.run(defaultRequest(worktree, { role: 'reviewer', write: false }));

  assert.equal(captured[0].command, 'claude');
  assert.deepEqual(captured[0].args, [
    '-p', 'Issue prompt body',
    '--append-system-prompt', ROLE_PROMPTS.implementer,
    '--output-format', 'json',
    '--model', 'claude-sonnet',
    '--max-turns', '4',
    '--permission-mode', 'bypassPermissions',
  ]);

  assert.equal(captured[1].command, 'claude');
  assert.deepEqual(captured[1].args, [
    '-p', 'Issue prompt body',
    '--append-system-prompt', ROLE_PROMPTS.reviewer,
    '--output-format', 'json',
    '--model', 'claude-sonnet',
    '--max-turns', '4',
    '--permission-mode', 'plan',
  ]);
});

test('pi row builds pi argv', async () => {
  const worktree = await makeWorktree();
  let captured;
  const spawn = mockSpawn(async (ctx) => {
    captured = ctx;
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: makeSettings('pi', 'pi-model'),
    native: { run: async () => validResult() },
    spawn,
  });

  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.equal(captured.command, 'pi');
  assert.deepEqual(captured.args.slice(0, 4), [
    '--no-session', '--model', 'pi-model', '-p',
  ]);
  assert.ok(captured.args[4].startsWith(ROLE_PROMPTS.implementer));
  assert.match(captured.args[4], /Issue prompt body/);
});

test('an id with no row throws', async () => {
  const worktree = await makeWorktree();
  const settings = makeSettings('no-such-harness', 'some-model');
  assert.throws(
    () => assertDispatchTarget(settings, 'implementer'),
    /unsupported harness: no-such-harness/,
  );
  const adapter = createAdapter({
    settings,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async () => ({ code: 0 })),
  });
  await assert.rejects(
    () => adapter.run(defaultRequest(worktree)),
    /unsupported harness: no-such-harness/,
  );
});

test('grok argv from D2 is unchanged', async () => {
  const worktree = await makeWorktree();
  const captured = [];
  const spawn = mockSpawn(async (ctx) => {
    captured.push(ctx);
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: makeSettings('grok', 'composer-2.5'),
    native: { run: async () => validResult() },
    spawn,
    grokCommand: 'grok',
  });

  await adapter.run(defaultRequest(worktree, { role: 'implementer', write: true }));
  await adapter.run(defaultRequest(worktree, { role: 'reviewer', write: false }));

  const writerArgs = captured[0].args;
  assert.equal(captured[0].command, 'grok');
  assert.equal(writerArgs[0], '--prompt-file');
  assert.equal(writerArgs[2], '--system-prompt-file');
  assert.deepEqual(writerArgs.slice(4), [
    '--cwd', worktree,
    '--output-format', 'json',
    '-m', 'composer-2.5',
    '--max-turns', '4',
    '--no-memory',
    '--permission-mode', 'bypassPermissions',
    '--deny', 'docs/design/v2.md',
  ]);

  const reviewerArgs = captured[1].args;
  assert.equal(captured[1].command, 'grok');
  assert.deepEqual(reviewerArgs.slice(4), [
    '--cwd', worktree,
    '--output-format', 'json',
    '-m', 'composer-2.5',
    '--max-turns', '4',
    '--no-memory',
    '--permission-mode', 'auto',
    '--sandbox', 'enabled',
  ]);
});
