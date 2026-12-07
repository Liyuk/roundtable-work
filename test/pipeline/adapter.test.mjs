import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assertDispatchTarget, appendCaptured, createAdapter, validateRoleResult } from '../../runtime/pipeline.ts';

const BASE_SETTINGS = {
  version: 1,
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  merge: {
    safetyPaths: ['docs/design/v2.md'],
  },
};

const REQUIRED_FLAGS = [
  '--prompt-file',
  '--system-prompt-file',
  '--cwd',
  '--output-format',
  'json',
  '--json-schema',
  '-m',
  '--max-turns',
  '--no-memory',
];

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

async function makeWorktree() {
  const dir = await mkdtemp(join(tmpdir(), 'rt-adapter-wt-'));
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
        const result = await handler({ command, args, options, emitStdout: (t) => stdoutListeners.forEach((fn) => fn(Buffer.from(t))), emitStderr: (t) => stderrListeners.forEach((fn) => fn(Buffer.from(t))) });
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

test('grok dispatch passes required argv and omits --worktree', async () => {
  const worktree = await makeWorktree();
  let captured;
  const spawn = mockSpawn(async (ctx) => {
    captured = ctx;
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.ok(captured, 'spawn was called');
  assert.equal(captured.command, 'grok');
  for (const flag of REQUIRED_FLAGS) {
    assert.ok(captured.args.includes(flag), `missing ${flag}`);
  }
  assert.ok(!captured.args.includes('--worktree'));
  assert.ok(!captured.args.includes('--worktree-ref'));
  assert.ok(!captured.args.includes('-p'));
  assert.ok(!captured.args.includes('--reasoning-effort'));
  assert.ok(!captured.args.includes('--rules'));
  assert.equal(captured.options.cwd, worktree);
  const promptIdx = captured.args.indexOf('--prompt-file');
  const promptPath = captured.args[promptIdx + 1];
  assert.ok(promptPath, 'prompt file path recorded');
  assert.ok(!promptPath.startsWith(worktree), 'prompt files are outside the worktree');
});

test('appendCaptured keeps at most the last 1 MiB', () => {
  const chunk = Buffer.alloc(512 * 1024, 'a');
  let s = '';
  s = appendCaptured(s, chunk);
  s = appendCaptured(s, chunk);
  s = appendCaptured(s, chunk);
  assert.equal(s.length, 1024 * 1024);
  assert.ok(s.endsWith('a'.repeat(1024)));
});

test('chatty stderr is capped and weekly-limit text at the tail still yields budget', async () => {
  const worktree = await makeWorktree();
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStderr(`${'n'.repeat(2 * 1024 * 1024)}plan weekly-limit reached`);
    return { code: 2 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'budget');
});

test('schema-valid JSON yields ok', async () => {
  const worktree = await makeWorktree();
  const payload = validResult({ runId: 'valid-run' });
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(payload));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.notEqual(result.runId, 'valid-run');
  assert.equal(validateRoleResult(result), true);
});

test('each grok dispatch gets a parent runId even when the model echoes the same value', async () => {
  const worktree = await makeWorktree();
  const payload = validResult({ runId: 'same' });
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(payload));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const first = await adapter.run(defaultRequest(worktree));
  const second = await adapter.run(defaultRequest(worktree));
  assert.notEqual(first.runId, 'same');
  assert.notEqual(second.runId, 'same');
  assert.notEqual(first.runId, second.runId);
});

test('invalid JSON on exit 0 yields error', async () => {
  const worktree = await makeWorktree();
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify({ runId: 'x', status: 'ok', verdict: null, head: null, artifacts: 'nope' }));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'error');
});

test('adapter kill at timeoutMs yields timeout', async () => {
  const worktree = await makeWorktree();
  const spawn = (command, args, options) => {
    const listeners = { close: [], error: [] };
    let killed = false;
    const child = {
      stdout: { on() {} },
      stderr: { on() {} },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() { killed = true; },
    };
    setTimeout(() => {
      assert.equal(killed, true);
      for (const fn of listeners.close) fn(null, 'SIGTERM');
    }, 5);
    return child;
  };
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree, { timeoutMs: 5 }));
  assert.equal(result.status, 'timeout');
});

test('weekly-limit non-zero exit yields budget', async () => {
  const worktree = await makeWorktree();
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStderr('plan weekly-limit reached');
    return { code: 2 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'budget');
});

test('dispatch onto an unshipped harness throws', async () => {
  const worktree = await makeWorktree();
  const settings = structuredClone(BASE_SETTINGS);
  settings.roles.implementer = { mode: 'dispatch', harness: 'codex', model: 'composer-2.5' };
  const adapter = createAdapter({
    settings,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async () => ({ code: 0 })),
    grokCommand: 'grok',
  });
  await assert.rejects(() => adapter.run(defaultRequest(worktree)), /unsupported harness: codex/);
});

test('dispatch onto a model the row does not name throws', () => {
  assert.throws(
    () => assertDispatchTarget(BASE_SETTINGS, 'implementer', { model: 'other-model' }),
    /refusing "other-model"/,
  );
});

test('dispatch onto a harness the row does not name throws', () => {
  assert.throws(
    () => assertDispatchTarget(BASE_SETTINGS, 'implementer', { harness: 'codex' }),
    /refusing "codex"/,
  );
});

test('dispatch row without model throws', async () => {
  const worktree = await makeWorktree();
  const settings = structuredClone(BASE_SETTINGS);
  settings.roles.implementer = { mode: 'dispatch', harness: 'grok', model: '' };
  const adapter = createAdapter({
    settings,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async () => ({ code: 0 })),
    grokCommand: 'grok',
  });
  await assert.rejects(() => adapter.run(defaultRequest(worktree)), /requires a model/);
});

test('native mode does not spawn grok', async () => {
  const worktree = await makeWorktree();
  let spawnCalls = 0;
  const adapter = createAdapter({
    settings: {
      ...BASE_SETTINGS,
      roles: { ...BASE_SETTINGS.roles, implementer: { mode: 'native' } },
    },
    native: { run: async () => validResult({ runId: 'native-run' }) },
    spawn: () => { spawnCalls += 1; throw new Error('should not spawn'); },
    grokCommand: 'grok',
  });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(spawnCalls, 0);
  assert.equal(result.runId, 'native-run');
});

test('implementer argv uses acceptEdits and safety deny paths', async () => {
  const worktree = await makeWorktree();
  let args;
  const spawn = mockSpawn(async (ctx) => {
    args = ctx.args;
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  await adapter.run(defaultRequest(worktree));
  assert.ok(args.includes('acceptEdits'));
  assert.ok(args.includes('docs/design/v2.md'));
});

test('reviewer argv uses dontAsk and sandbox without deny write', async () => {
  const worktree = await makeWorktree();
  let args;
  const spawn = mockSpawn(async (ctx) => {
    args = ctx.args;
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  await adapter.run(defaultRequest(worktree, { role: 'reviewer', write: false }));
  assert.ok(args.includes('dontAsk'));
  assert.ok(args.includes('--sandbox'));
  const writeDeny = args.indexOf('--deny');
  assert.equal(writeDeny, -1, 'reviewer does not pass --deny');
});