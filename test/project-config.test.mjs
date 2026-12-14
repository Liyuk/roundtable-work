import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createHarness } from '../runtime/harness.ts';
import {
  configCandidates,
  findConfigPath,
  globalConfigFromDocument,
  HARNESS_PRESETS,
  loadProjectConfig,
  parseConfigDocument,
  projectConfigFromDocument,
} from '../runtime/project-config.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function fakeSpawn(stdout) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args, options });
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (stdout) handle.onOut?.(Buffer.from(stdout));
      handle.onClose?.(0, null);
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

test('harness: claude expands to command preset with claude -p and required placeholders', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: claude
    model: claude-sonnet-4-6
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.roles.implementer.harness, 'command');
  assert.equal(config.roles.implementer.model, 'claude-sonnet-4-6');
  assert.equal(config.roles.implementer.command, HARNESS_PRESETS.claude);
  assert.match(config.roles.implementer.command, /claude -p/);
  assert.match(config.roles.implementer.command, /\{model\}/);
  assert.match(config.roles.implementer.command, /\{worktree\}/);
  assert.match(config.roles.implementer.command, /\{promptFile\}/);
  // splitter inherits implementer when omitted
  assert.deepEqual(config.roles.splitter, config.roles.implementer);
});

test('harness: codex expands to command preset with codex exec and required placeholders', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: codex
    model: gpt-5.3-codex
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.roles.implementer.harness, 'command');
  assert.equal(config.roles.implementer.model, 'gpt-5.3-codex');
  assert.equal(config.roles.implementer.command, HARNESS_PRESETS.codex);
  assert.match(config.roles.implementer.command, /codex exec/);
  assert.match(config.roles.implementer.command, /\{model\}/);
  assert.match(config.roles.implementer.command, /\{worktree\}/);
  assert.match(config.roles.implementer.command, /\{promptFile\}/);
});

test('harness: pi expands to command preset with pi -p and required placeholders', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: pi
    model: claude-sonnet-4-6
    effort: medium
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.roles.implementer.harness, 'command');
  assert.equal(config.roles.implementer.model, 'claude-sonnet-4-6');
  assert.equal(config.roles.implementer.effort, 'medium');
  assert.equal(config.roles.implementer.command, HARNESS_PRESETS.pi);
  assert.match(config.roles.implementer.command, /pi -p/);
  assert.match(config.roles.implementer.command, /--model/);
  assert.match(config.roles.implementer.command, /\{model\}/);
  assert.match(config.roles.implementer.command, /--thinking/);
  assert.match(config.roles.implementer.command, /\{effort\}/);
  assert.match(config.roles.implementer.command, /\{worktree\}/);
  assert.match(config.roles.implementer.command, /@\{promptFile\}/);
  assert.deepEqual(config.roles.splitter, config.roles.implementer);
});

test('explicit command: override is respected for claude, codex, and pi presets', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: claude
    model: claude-sonnet-4-6
    command: claude -p "custom {promptFile}" --model {model}
  reviewer:
    harness: codex
    model: gpt-5.3-codex
    command: codex exec -m {model} -C {worktree} "review {promptFile}"
  fixer:
    harness: pi
    model: claude-sonnet-4-6
    command: pi -p --model {model} "@{promptFile}"
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.roles.implementer.harness, 'command');
  assert.equal(
    config.roles.implementer.command,
    'claude -p "custom {promptFile}" --model {model}',
  );
  assert.equal(config.roles.reviewer.harness, 'command');
  assert.equal(
    config.roles.reviewer.command,
    'codex exec -m {model} -C {worktree} "review {promptFile}"',
  );
  assert.equal(config.roles.fixer.harness, 'command');
  assert.equal(
    config.roles.fixer.command,
    'pi -p --model {model} "@{promptFile}"',
  );
});

test('global supervisor config also expands claude, codex, and pi presets', () => {
  const globalClaude = globalConfigFromDocument(parseConfigDocument(`
supervisor:
  harness: claude
  model: claude-sonnet-4-6
`));
  assert.equal(globalClaude.supervisor?.harness, 'command');
  assert.equal(globalClaude.supervisor?.command, HARNESS_PRESETS.claude);

  const globalCodex = globalConfigFromDocument(parseConfigDocument(`
supervisor:
  harness: codex
  model: gpt-5.3-codex
  command: codex exec -m {model} --custom
`));
  assert.equal(globalCodex.supervisor?.harness, 'command');
  assert.equal(globalCodex.supervisor?.command, 'codex exec -m {model} --custom');

  const globalPi = globalConfigFromDocument(parseConfigDocument(`
supervisor:
  harness: pi
  model: claude-sonnet-4-6
  effort: high
`));
  assert.equal(globalPi.supervisor?.harness, 'command');
  assert.equal(globalPi.supervisor?.command, HARNESS_PRESETS.pi);
});

test('expanded claude, codex, and pi role configs resolve to working command adapters', async () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: claude
    model: claude-sonnet-4-6
  reviewer:
    harness: codex
    model: gpt-5.3-codex
  fixer:
    harness: pi
    model: claude-sonnet-4-6
    effort: high
`);
  const config = projectConfigFromDocument(doc);
  const roleResult = JSON.stringify({
    runId: 'r1',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence: [],
    usage: { input: 1, output: 1, parseOk: true },
  });

  const claudeSpawn = fakeSpawn(JSON.stringify({ type: 'result', result: roleResult }));
  const claudeAdapter = createHarness({ role: config.roles.implementer, spawn: claudeSpawn });
  assert.equal(claudeAdapter.name, 'command');
  const claudeOutcome = await claudeAdapter.run({
    role: 'implementer',
    prompt: 'hello',
    model: config.roles.implementer.model,
    worktree: '/tmp/wt-claude',
    timeoutSec: 60,
    write: true,
  });
  assert.equal(claudeOutcome.result.status, 'ok');
  assert.equal(claudeSpawn.calls.length, 1);
  assert.match(claudeSpawn.calls[0].args.join(' '), /claude -p/);
  assert.match(claudeSpawn.calls[0].args.join(' '), /claude-sonnet-4-6/);
  assert.match(claudeSpawn.calls[0].args.join(' '), /\/tmp\/wt-claude/);

  const codexSpawn = fakeSpawn(roleResult);
  const codexAdapter = createHarness({ role: config.roles.reviewer, spawn: codexSpawn });
  assert.equal(codexAdapter.name, 'command');
  const codexOutcome = await codexAdapter.run({
    role: 'reviewer',
    prompt: 'review this',
    model: config.roles.reviewer.model,
    worktree: '/tmp/wt-codex',
    timeoutSec: 60,
    write: false,
  });
  assert.equal(codexOutcome.result.status, 'ok');
  assert.equal(codexSpawn.calls.length, 1);
  assert.match(codexSpawn.calls[0].args.join(' '), /codex exec/);
  assert.match(codexSpawn.calls[0].args.join(' '), /gpt-5\.3-codex/);
  assert.match(codexSpawn.calls[0].args.join(' '), /\/tmp\/wt-codex/);

  const piSpawn = fakeSpawn(roleResult);
  const piAdapter = createHarness({ role: config.roles.fixer, spawn: piSpawn });
  assert.equal(piAdapter.name, 'command');
  const piOutcome = await piAdapter.run({
    role: 'fixer',
    prompt: 'fix this',
    model: config.roles.fixer.model,
    effort: config.roles.fixer.effort,
    worktree: '/tmp/wt-pi',
    timeoutSec: 60,
    write: true,
  });
  assert.equal(piOutcome.result.status, 'ok');
  assert.equal(piSpawn.calls.length, 1);
  assert.match(piSpawn.calls[0].args.join(' '), /pi -p/);
  assert.match(piSpawn.calls[0].args.join(' '), /claude-sonnet-4-6/);
  assert.match(piSpawn.calls[0].args.join(' '), /--thinking "high"/);
  assert.match(piSpawn.calls[0].args.join(' '), /\/tmp\/wt-pi/);
});

test('docs/examples/roundtable-{claude,codex,pi}.yml parse cleanly without agy', () => {
  for (const [file, presetKey] of [
    ['docs/examples/roundtable-claude.yml', 'claude'],
    ['docs/examples/roundtable-codex.yml', 'codex'],
    ['docs/examples/roundtable-pi.yml', 'pi'],
  ]) {
    const raw = readFileSync(join(repoRoot, file), 'utf8');
    assert.doesNotMatch(raw, /\bagy\b/i, `${file} must not reference agy`);
    assert.doesNotMatch(raw, /gemini-4-/i, `${file} must not reference private model IDs`);
    const parsed = projectConfigFromDocument(parseConfigDocument(raw));
    for (const roleName of ['implementer', 'reviewer', 'fixer', 'splitter']) {
      assert.equal(parsed.roles[roleName].harness, 'command');
      assert.equal(parsed.roles[roleName].command, HARNESS_PRESETS[presetKey]);
      assert.ok(parsed.roles[roleName].model, `${file} ${roleName} should specify a model`);
    }
  }
});

test('loadProjectConfig prefers .solosteward.yml / .solosteward.json and falls back to .roundtable.*', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'solosteward-cfg-'));
  try {
    assert.deepEqual(
      configCandidates(dir).map((p) => p.slice(dir.length + 1)),
      [
        '.solosteward.yml',
        '.solosteward.yaml',
        '.solosteward.json',
        '.roundtable.yml',
        '.roundtable.yaml',
        '.roundtable.json',
      ],
    );

    // Missing config throws
    await assert.rejects(() => loadProjectConfig(dir), /missing \.solosteward\.yml/);

    // Falls back to .roundtable.json when only .roundtable.json exists
    writeFileSync(join(dir, '.roundtable.json'), JSON.stringify({ checkCommand: 'echo rt-json', lanes: 1 }));
    assert.equal(await findConfigPath(dir), join(dir, '.roundtable.json'));
    assert.equal((await loadProjectConfig(dir)).checkCommand, 'echo rt-json');

    // Falls back to .roundtable.yml over .roundtable.json when .solosteward.* is absent
    writeFileSync(join(dir, '.roundtable.yml'), 'checkCommand: echo rt-yml\nlanes: 2\n');
    assert.equal(await findConfigPath(dir), join(dir, '.roundtable.yml'));
    assert.equal((await loadProjectConfig(dir)).checkCommand, 'echo rt-yml');

    // .solosteward.json takes precedence over .roundtable.yml
    writeFileSync(join(dir, '.solosteward.json'), JSON.stringify({ checkCommand: 'echo ss-json', lanes: 3 }));
    assert.equal(await findConfigPath(dir), join(dir, '.solosteward.json'));
    assert.equal((await loadProjectConfig(dir)).checkCommand, 'echo ss-json');

    // .solosteward.yml takes precedence over .solosteward.json and .roundtable.yml
    writeFileSync(join(dir, '.solosteward.yml'), 'checkCommand: echo ss-yml\nlanes: 4\n');
    assert.equal(await findConfigPath(dir), join(dir, '.solosteward.yml'));
    const loaded = await loadProjectConfig(dir);
    assert.equal(loaded.checkCommand, 'echo ss-yml');
    assert.equal(loaded.lanes, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('command harness exposes SOLOSTEWARD_* env vars alongside legacy ROUNDTABLE_* vars', async () => {
  const roleResult = JSON.stringify({
    runId: 'r1',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence: [],
    usage: { input: 1, output: 1, parseOk: true },
  });
  const spawn = fakeSpawn(roleResult);
  const adapter = createHarness({
    role: { harness: 'command', model: 'm-test', command: 'echo ok', jsonSchema: true },
    spawn,
  });

  await adapter.run({
    role: 'implementer',
    prompt: 'do work',
    model: 'm-test',
    worktree: '/tmp/wt-env',
    timeoutSec: 30,
    write: true,
  });

  assert.equal(spawn.calls.length, 1);
  const env = spawn.calls[0].options.env;
  assert.equal(env.SOLOSTEWARD_PROMPT, 'do work');
  assert.equal(env.ROUNDTABLE_PROMPT, 'do work');
  assert.equal(env.SOLOSTEWARD_MODEL, 'm-test');
  assert.equal(env.ROUNDTABLE_MODEL, 'm-test');
  assert.equal(env.SOLOSTEWARD_MODE, 'write');
  assert.equal(env.ROUNDTABLE_MODE, 'write');
  assert.ok(env.SOLOSTEWARD_SCHEMA);
  assert.equal(env.SOLOSTEWARD_SCHEMA, env.ROUNDTABLE_SCHEMA);
  assert.equal(env.SOLOSTEWARD_WORKTREE, '/tmp/wt-env');
  assert.equal(env.ROUNDTABLE_WORKTREE, '/tmp/wt-env');
  assert.equal(env.SOLOSTEWARD_ROLE, 'implementer');
  assert.equal(env.ROUNDTABLE_ROLE, 'implementer');
  assert.equal(env.SOLOSTEWARD_SESSION_ID, '');
  assert.equal(env.ROUNDTABLE_SESSION_ID, '');
  assert.equal(env.SOLOSTEWARD_RESUME, '0');
  assert.equal(env.ROUNDTABLE_RESUME, '0');

  await adapter.runSession({
    role: 'supervisor',
    prompt: 'check session',
    model: 'm-sup',
    worktree: '/tmp/wt-sup',
    timeoutSec: 30,
    write: false,
    sessionId: 'sess-123',
    resume: true,
  });

  assert.equal(spawn.calls.length, 2);
  const sessionEnv = spawn.calls[1].options.env;
  assert.equal(sessionEnv.SOLOSTEWARD_MODE, 'plan');
  assert.equal(sessionEnv.ROUNDTABLE_MODE, 'plan');
  assert.equal(sessionEnv.SOLOSTEWARD_SESSION_ID, 'sess-123');
  assert.equal(sessionEnv.ROUNDTABLE_SESSION_ID, 'sess-123');
  assert.equal(sessionEnv.SOLOSTEWARD_RESUME, '1');
  assert.equal(sessionEnv.ROUNDTABLE_RESUME, '1');
});
