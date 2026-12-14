import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createHarness } from '../runtime/harness.ts';
import {
  globalConfigFromDocument,
  HARNESS_PRESETS,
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
