import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { contextTokensFromUsage, createHarness, tokensFromUsage } from '../../runtime/harness.ts';
import { dataRoot, loadSupervisorSession } from '../../runtime/registry.ts';
import {
  deliverSupervisorWake,
  runSupervisorChat,
  supervisorMemoryPath,
} from '../../runtime/supervisor-control.ts';
import {
  createSupervisorSessionRunner,
  DEFAULT_CONTEXT_THRESHOLD_TOKENS,
} from '../../runtime/supervisor-session.ts';

function fakeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    const call = { command, args, options };
    calls.push(call);
    const answer = script(call, calls.length);
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (answer.stderr) handle.onErr?.(Buffer.from(answer.stderr));
      if (answer.stdout) handle.onOut?.(Buffer.from(answer.stdout));
      handle.onClose?.(answer.code ?? 0, null);
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

function promptArg(args) {
  const idx = args.indexOf('-p');
  return idx >= 0 ? args[idx + 1] : '';
}

function convArg(args) {
  const idx = args.indexOf('--conversation');
  return idx >= 0 ? args[idx + 1] : null;
}

test('tokensFromUsage and contextTokensFromUsage capture cached-read context growth', () => {
  const tokens = tokensFromUsage({
    input_tokens: 1_200,
    output_tokens: 300,
    cache_read_input_tokens: 115_000,
  });
  assert.equal(tokens.input, 1_200);
  assert.equal(tokens.output, 300);
  assert.equal(tokens.cacheRead, 115_000);
  assert.equal(contextTokensFromUsage(tokens), 116_500);
  assert.equal(DEFAULT_CONTEXT_THRESHOLD_TOKENS, 100_000);
});

test('supervisor rotates to a new conversation when context exceeds threshold and preserves memory and transcript', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-rotate-'));
  try {
    mkdirSync(join(dataRoot(home), 'supervisor-session'), { recursive: true });
    writeFileSync(supervisorMemoryPath(home), 'Keep PRs small.\nAlways run checks before merging.\n');
    const memoryBefore = readFileSync(supervisorMemoryPath(home), 'utf8');

    const transcriptPath = join(dataRoot(home), 'supervisor-session', 'transcript.jsonl');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ at: '2026-12-10T00:00:00.000Z', role: 'owner', text: 'Watch #998 closely' })}\n`,
    );

    const spawn = fakeSpawn((_call, index) => {
      if (index === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            conversation_id: 'agy-conv-1',
            response: 'Turn 1 holding.\n```solosteward-directives\n{"actions":[{"type":"hold","reason":"ok"}]}\n```',
            usage: { input_tokens: 400, output_tokens: 100, cache_read_tokens: 500 },
          }),
        };
      }
      if (index === 2) {
        return {
          code: 0,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            conversation_id: 'agy-conv-1',
            response: 'Turn 2 advancing.\n```solosteward-directives\n{"actions":[{"type":"advance"}]}\n```',
            usage: { input_tokens: 500, output_tokens: 200, cache_read_tokens: 1_200 },
          }),
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          conversation_id: 'agy-conv-2',
          response: 'Turn 3 fresh conversation.\n```solosteward-directives\n{"actions":[{"type":"hold","reason":"seeded"}]}\n```',
          usage: { input_tokens: 350, output_tokens: 80, cache_read_tokens: 0 },
        }),
      };
    });

    const notes = [];
    let advanceCalls = 0;
    const adapter = createHarness({
      role: { harness: 'agy', model: 'gemini-test', effort: 'medium' },
      spawn,
    });
    const deps = {
      binding: {
        adapter,
        model: 'gemini-test',
        worktree: tmpdir(),
        contextThresholdTokens: 1_500,
      },
      now: () => 1_700_000_000_000,
      advance: async () => {
        advanceCalls += 1;
        return { restart: false };
      },
      onNote: (line) => {
        notes.push(line);
      },
    };

    // Turn 1: initial conversation starts (contextTokens = 1000 <= 1500).
    await deliverSupervisorWake({
      home,
      events: [],
      status: 'lane-0: idle',
      queueStatus: 'idle=1 queued=0',
      deps,
    });
    assert.equal(convArg(spawn.calls[0].args), null);
    let session = await loadSupervisorSession(home);
    assert.equal(session?.sessionId, 'agy-conv-1');
    assert.equal(session?.turnCount, 1);
    assert.equal(session?.contextTokens, 1_000);
    assert.equal(notes.some((line) => line.includes('rotated')), false);

    // Turn 2: below threshold before turn -> resumes agy-conv-1; after turn exceeds threshold (1900 > 1500),
    // and its `advance` directive is still applied before any rotation occurs.
    const wake2 = await deliverSupervisorWake({
      home,
      events: [],
      status: 'lane-0: working #998',
      queueStatus: 'idle=0 queued=1',
      deps,
    });
    assert.equal(convArg(spawn.calls[1].args), 'agy-conv-1');
    assert.equal(advanceCalls, 1);
    assert.notEqual(wake2.restart, true);
    session = await loadSupervisorSession(home);
    assert.equal(session?.sessionId, 'agy-conv-1');
    assert.equal(session?.turnCount, 2);
    assert.equal(session?.contextTokens, 1_900);
    assert.equal(notes.some((line) => line.includes('rotated')), false);

    const transcriptBeforeRotation = readFileSync(transcriptPath, 'utf8');

    // Turn 3: recorded contextTokens (1900) > threshold (1500) -> rotates to agy-conv-2 without --conversation,
    // seeded with role prompt, memory.md, current lane status, and recent transcript.
    await deliverSupervisorWake({
      home,
      events: [],
      status: 'lane-0: reviewing #998 (PR #101)',
      queueStatus: 'idle=0 queued=0',
      deps,
    });
    assert.equal(convArg(spawn.calls[2].args), null);
    const seedPrompt = promptArg(spawn.calls[2].args);
    assert.match(seedPrompt, /You are the persistent SoloSteward supervisor/);
    assert.match(seedPrompt, /Keep PRs small\./);
    assert.match(seedPrompt, /lane-0: reviewing #998 \(PR #101\)/);
    assert.match(seedPrompt, /Watch #998 closely/);
    assert.match(seedPrompt, /Turn 2 advancing\./);

    session = await loadSupervisorSession(home);
    assert.equal(session?.sessionId, 'agy-conv-2');
    assert.equal(session?.turnCount, 1);
    assert.equal(session?.contextTokens, 430);

    // Rotation logged with old id, new id, and size.
    const rotationLog = notes.find((line) => line.includes('rotated'));
    assert.ok(rotationLog);
    assert.match(rotationLog, /agy-conv-1/);
    assert.match(rotationLog, /agy-conv-2/);
    assert.match(rotationLog, /1900/);

    // memory.md is unchanged and transcript.jsonl kept all prior entries.
    assert.equal(readFileSync(supervisorMemoryPath(home), 'utf8'), memoryBefore);
    const transcriptAfter = readFileSync(transcriptPath, 'utf8');
    assert.equal(transcriptAfter.startsWith(transcriptBeforeRotation), true);
    assert.match(transcriptAfter, /Turn 3 fresh conversation\./);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('rotation writes supervisor.log when onNote is omitted and honors supervisor.json threshold', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-rot-cfg-'));
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        harness: 'agy',
        model: 'gemini-test',
        worktree: tmpdir(),
        contextThresholdTokens: 500,
      }),
    );

    const spawn = fakeSpawn((_call, index) => ({
      code: 0,
      stdout: JSON.stringify({
        status: 'SUCCESS',
        conversation_id: index === 1 ? 'conv-a' : 'conv-b',
        response: `Reply ${index}`,
        usage: { input_tokens: 300, output_tokens: 50, cache_read_tokens: index === 1 ? 300 : 0 },
      }),
    }));

    const chat1 = await runSupervisorChat({
      home,
      message: 'Status?',
      status: 'lane-0: idle',
      deps: { spawn, now: () => 1_700_000_000_000 },
    });
    assert.equal(chat1.sessionId, 'conv-a');
    assert.equal(convArg(spawn.calls[0].args), null);

    // First turn recorded 650 > 500 from supervisor.json, so second turn rotates.
    const chat2 = await runSupervisorChat({
      home,
      message: 'Check again',
      status: 'lane-0: busy #12',
      deps: { spawn, now: () => 1_700_000_060_000 },
    });
    assert.equal(chat2.sessionId, 'conv-b');
    assert.equal(convArg(spawn.calls[1].args), null);
    const seed = promptArg(spawn.calls[1].args);
    assert.match(seed, /lane-0: busy #12/);
    assert.match(seed, /Status\?/);

    const log = readFileSync(join(dataRoot(home), 'supervisor.log'), 'utf8');
    assert.match(log, /old=conv-a/);
    assert.match(log, /new=conv-b/);
    assert.match(log, /size=650/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('below default 100k threshold, runner resumes the same session without rotating', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-no-rot-'));
  try {
    const calls = [];
    const adapter = {
      name: 'fake',
      supportsJsonSchema: false,
      async run() {
        throw new Error('unexpected');
      },
      async runSession(request) {
        calls.push(request);
        return {
          ok: true,
          sessionId: request.resume ? request.sessionId : 'conv-stay',
          text: 'ok',
          retryable: false,
          timedOut: false,
          tokens: { input: 10_000, output: 2_000, thinking: 0, cacheRead: 80_000, total: 92_000 },
        };
      },
    };
    const runner = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: 'm1',
    });

    const t1 = await runner.sendTurn('turn 1');
    assert.equal(t1.rotated, false);
    assert.equal(t1.session.contextTokens, 92_000);

    const t2 = await runner.sendTurn('turn 2');
    assert.equal(t2.rotated, false);
    assert.equal(t2.resumed, true);
    assert.equal(t2.session.sessionId, 'conv-stay');
    assert.equal(calls[1].resume, true);
    assert.equal(calls[1].sessionId, 'conv-stay');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
