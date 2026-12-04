import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHarnessConfig, implementerLaunch, HARNESS_CONFIG } from '../../runtime/lib/harness.mjs';
import { ROLES } from '../../runtime/lib/routing.mjs';

const withDir = (fn) => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt303-harness-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

// Fake binary that appends its argv to a log file.
async function fakeBinary(dir, name) {
  const log = join(dir, `${name}.log`);
  const bin = join(dir, name);
  await writeFile(bin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
`);
  await chmod(bin, 0o755);
  return { bin, log };
}

// A settings table whose developer is a dispatch row on `harness`; other roles are native (omitted).
const tableWith = (dir, developer, chief) => {
  const file = join(dir, `harness.config.json`);
  const family = (harness, label) => (harness === 'codex' ? {} : { family: label });
  const roles = { developer: { mode: 'dispatch', harness: developer, ...family(developer, 'haiku'), model: 'vendor/developer-model' } };
  if (chief) roles.chief = { mode: 'dispatch', harness: chief, ...family(chief, 'sonnet'), model: 'vendor/chief-model', ...(chief === 'codex' && { familyOverride: 'test fixture: chief on codex for launch-argv check' }) };
  const table = { version: 1, defaultMode: 'native', mainSession: 'host-agent', roles, implementerRole: 'developer', deny: [] };
  return writeFile(file, JSON.stringify(table)).then(() => file);
};

const facts = {
  window: 'w1',
  roles: Object.fromEntries(ROLES.map((role) => [role, { harness: 'pi', model: `vendor/${role}-model`, tier: 'standard' }])),
};

test('the in-repo config is native for every role, with no dispatch rows, and routes the implementer to developer', async () => {
  const config = await loadHarnessConfig(HARNESS_CONFIG);
  assert.equal(config.defaultMode, 'native');
  assert.deepEqual(config.roles, {});
  assert.equal(config.implementerRole, 'developer');
});

test('the config accepts a legacy role key and canonicalizes it to the new name', withDir(async (dir) => {
  const file = join(dir, 'harness.config.json');
  const table = JSON.parse(await readFile(await tableWith(dir, 'pi'), 'utf8'));
  table.roles = { crosscheck: { mode: 'dispatch', harness: 'pi', family: 'haiku', model: 'vendor/reviewer-model' } };
  await writeFile(file, JSON.stringify(table));
  const loaded = await loadHarnessConfig(file);
  assert.equal(loaded.roles.reviewer.harness, 'pi');
  assert.equal(Object.hasOwn(loaded.roles, 'crosscheck'), false);
}));

test('an unknown harness name in the config fails closed, naming the harness', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableWith(dir, 'deepseek')), /unknown harness: deepseek/);
}));

test('a dispatch row with a missing harness fails closed instead of defaulting to pi', withDir(async (dir) => {
  const file = join(dir, 'harness.config.json');
  await writeFile(file, JSON.stringify({ version: 1, defaultMode: 'native', mainSession: 'host-agent', roles: { developer: { mode: 'dispatch', model: 'm' } } }));
  await assert.rejects(loadHarnessConfig(file), /role "developer" dispatch requires a non-empty harness/);
}));

test('switching the implementer harness from pi to codex changes the launched args, with no role-code change', withDir(async (dir) => {
  const env = { PATH: process.env.PATH };
  const fakePi = await fakeBinary(dir, 'pi');
  const fakeCodex = await fakeBinary(dir, 'codex');
  const piConfig = await loadHarnessConfig(await tableWith(dir, 'pi'));
  const codexConfig = await loadHarnessConfig(await tableWith(dir, 'codex'));

  const pi = implementerLaunch({ config: piConfig, facts, command: fakePi.bin, spawnFn: spawn, env });
  const codex = implementerLaunch({ config: codexConfig, facts, command: fakeCodex.bin, spawnFn: spawn, env });
  assert.equal(await pi.launch({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'vendor/developer-model' }), 0);
  assert.equal(await codex.launch({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'vendor/developer-model' }), 0);

  assert.deepEqual(JSON.parse((await readFile(fakePi.log, 'utf8')).trim()).argv, ['--session-id', 's1', '--model', 'vendor/developer-model', '-p', 'P']);
  assert.deepEqual(JSON.parse((await readFile(fakeCodex.log, 'utf8')).trim()).argv, ['exec', '-m', 'vendor/developer-model', '-C', dir, '-s', 'workspace-write', '--', 'P']);
}));

test('the implementer model is the developer dispatch row', withDir(async (dir) => {
  const fake = await fakeBinary(dir, 'codex');
  const config = await loadHarnessConfig(await tableWith(dir, 'codex'));
  const { model } = implementerLaunch({ config, facts: { roles: { developer: { model: 'vendor/developer-model' } } }, command: fake.bin, spawnFn: spawn, env: { PATH: process.env.PATH } });
  assert.equal(model, 'vendor/developer-model');
}));

test('an implementer configured with the in-process host is refused when the table loads', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableWith(dir, 'host-agent')), /in-process host-agent; use mode native/);
}));

test('chief start refuses an unknown harness in the config before spawning anything', withDir(async (dir) => {
  const { main } = await import('../../bin/rt-chief.mjs');
  const harnessConfig = await tableWith(dir, 'pi');
  const table = JSON.parse(await readFile(harnessConfig, 'utf8'));
  table.roles = { chief: { mode: 'dispatch', harness: 'deepseek', model: 'm' } };
  await writeFile(harnessConfig, JSON.stringify(table));
  const err = [];
  const code = await main(['start', '--workspace', dir], {
    env: { RT_AGENT_BIN: join(dir, 'never-run') }, harnessConfig, stdout: { write() {} }, stderr: { write: (s) => err.push(s) },
  });
  assert.equal(code, 1);
  assert.match(err.join(''), /unknown harness: deepseek/);
}));

test('chief default launch takes its harness from roles.chief: switching pi to codex changes the launched argv', withDir(async (dir) => {
  const { main } = await import('../../bin/rt-chief.mjs');
  const bins = join(dir, 'bin');
  await mkdir(bins);
  const fakePi = await fakeBinary(bins, 'pi');
  const fakeCodex = await fakeBinary(bins, 'codex');
  const env = { PATH: `${bins}:${process.env.PATH}` };
  const runChief = async (chief) => {
    const ws = join(dir, chief); // a fresh workspace per run, so each start is a new session
    await mkdir(ws);
    const harnessConfig = await tableWith(dir, 'pi', chief);
    const code = await main(['start', '--workspace', ws], { env, harnessConfig, execute: async () => '', stdout: { write() {} }, stderr: { write() {} } });
    assert.equal(code, 0);
  };
  const argvOf = async (log) => JSON.parse((await readFile(log, 'utf8')).trim()).argv;

  await runChief('pi');
  const [flag, sessionId, modelFlag, model, p, prompt] = await argvOf(fakePi.log);
  assert.deepEqual([flag, modelFlag, model, p], ['--session-id', '--model', 'vendor/chief-model', '-p']);
  assert.ok(sessionId && prompt);

  await runChief('codex');
  const argv = await argvOf(fakeCodex.log);
  assert.deepEqual(argv.slice(0, 7), ['exec', '-m', 'vendor/chief-model', '-C', join(dir, 'codex'), '-s', 'workspace-write']);
  assert.equal(argv[7], '--');
  assert.ok(argv[8]);
  assert.equal(argv.length, 9);
}));
