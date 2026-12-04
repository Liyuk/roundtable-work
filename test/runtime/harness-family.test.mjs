import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { doctorReport } from '../../runtime/lib/doctor.mjs';
import { HARNESSES, HARNESS_CONFIG, dispatchTarget, familyOverridesOf, loadHarnessConfig, validateModes } from '../../runtime/lib/harness.mjs';

const withDir = (fn) => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt710-family-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

const OPERATOR = fileURLToPath(new URL('../../examples/operator/harness.json', import.meta.url));
const base = (roles = {}, families = {}, mainSession = 'host-agent') => ({ version: 1, defaultMode: 'native', mainSession, roles, families, deny: [] });
const MIXED = {
  version: 1,
  defaultMode: 'native',
  mainSession: 'host-agent',
  roles: {
    chief: { mode: 'native', family: 'opus' },
    researcher: { mode: 'native', family: 'sonnet' },
    developer: { mode: 'dispatch', harness: 'codex', model: 'model-dev' },
    fixer: { mode: 'dispatch', harness: 'codex', model: 'model-dev' },
    reviewer: { mode: 'native' },
    verifier: { mode: 'native' },
    security: { mode: 'native' },
  },
};

test('the shipped all-native table and the operator example both validate', async () => {
  assert.equal((await loadHarnessConfig(HARNESS_CONFIG)).mainSession, 'host-agent');
  const operator = await loadHarnessConfig(OPERATOR);
  assert.equal(operator.roles.chief.family, 'opus');
  assert.equal(operator.roles.developer.family, 'haiku');
});

test('the issue mixed table validates; codex dispatch rows carry the implicit codex family', () => {
  const config = validateModes(MIXED);
  assert.equal(config.roles.developer.family, 'codex');
  assert.equal(config.roles.reviewer.mode, 'native');
  assert.deepEqual(familyOverridesOf(config), []);
});

test('a non-codex dispatch row without family fails', () => {
  assert.throws(() => validateModes(base({ developer: { mode: 'dispatch', harness: 'pi', model: 'model-dev' } })), /role "developer" dispatch to "pi" requires a family/);
});

test('a codex dispatch row may not name a family other than codex', () => {
  assert.throws(() => validateModes(base({ developer: { mode: 'dispatch', harness: 'codex', model: 'm', family: 'opus' } })), /codex dispatch family must be "codex"/);
  assert.equal(validateModes(base({ developer: { mode: 'dispatch', harness: 'codex', model: 'm', family: 'codex' } })).roles.developer.family, 'codex');
});

test('a native row family must be a concrete family name', () => {
  assert.throws(() => validateModes(base({ chief: { mode: 'native', family: 'gpt' } })), /role "chief" has unknown family "gpt"/);
});

test('a design role on an execution-class family fails without familyOverride', () => {
  assert.throws(() => validateModes(base({ chief: { mode: 'native', family: 'haiku' } })), /role "chief" \(design\) cannot run on family "haiku" without familyOverride/);
  assert.throws(() => validateModes(base({ researcher: { mode: 'dispatch', harness: 'codex', model: 'm' } })), /role "researcher" \(design\) cannot run on family "codex" without familyOverride/);
});

test('an execution role on opus or sonnet fails without familyOverride', () => {
  assert.throws(() => validateModes(base({ developer: { mode: 'native', family: 'opus' } })), /role "developer" \(execution\) cannot run on family "opus" without familyOverride/);
  assert.throws(() => validateModes(base({ reviewer: { mode: 'dispatch', harness: 'pi', model: 'm', family: 'sonnet' } })), /role "reviewer" \(execution\) cannot run on family "sonnet" without familyOverride/);
});

test('a native row that names a harness or model still fails', () => {
  assert.throws(() => validateModes(base({ chief: { mode: 'native', family: 'opus', harness: 'pi' } })), /is native and must not name a harness or model/);
  assert.throws(() => validateModes(base({ chief: { mode: 'native', family: 'opus', model: 'm' } })), /is native and must not name a harness or model/);
});

test('familyOverride is accepted and reported as an override', () => {
  const config = validateModes(base({ chief: { mode: 'native', family: 'haiku', familyOverride: 'owner: test escalation' } }));
  assert.deepEqual(familyOverridesOf(config), [{ role: 'chief', family: 'haiku' }]);
  assert.throws(() => validateModes(base({ chief: { mode: 'native', family: 'haiku', familyOverride: '' } })), /familyOverride must be a non-empty reason/);
});

test('the #567 map passes the same check: a design role on an execution-class family fails closed unless overridden', () => {
  assert.throws(() => validateModes(base({}, { chief: { family: 'execution' } })), /role "chief" would start on family "execution"/);
  const config = validateModes(base({}, { chief: { family: 'execution', override: 'owner: test escalation' } }));
  assert.deepEqual(familyOverridesOf(config), [{ role: 'chief', family: 'haiku' }]);
});

test('dispatchTarget refuses a harness without modelSelect, naming harness and role', () => {
  const config = { defaultMode: 'native', roles: { developer: { mode: 'dispatch', harness: 'host-agent', model: 'm', family: 'haiku' } } };
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: process.execPath }), { message: 'harness "host-agent" for role "developer" cannot select a model' });
});

test('dispatchTarget returns adapter, model, command and family for a model-select harness', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt710-dispatch-'));
  try {
    const bin = join(dir, 'pi');
    await writeFile(bin, '#!/bin/sh\n');
    await chmod(bin, 0o755);
    const config = validateModes(base({ developer: { mode: 'dispatch', harness: 'pi', model: 'model-dev', family: 'haiku' } }));
    const target = dispatchTarget(config, 'developer', {}, { command: bin });
    assert.deepEqual({ model: target.model, command: target.command, family: target.family }, { model: 'model-dev', command: bin, family: 'haiku' });
    assert.equal(target.adapter.name, 'pi');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('modelSelect is declared for pi and codex only', () => {
  assert.equal(HARNESSES.pi.capabilities.modelSelect, true);
  assert.equal(HARNESSES.codex.capabilities.modelSelect, true);
  assert.equal(HARNESSES['host-agent'].capabilities.modelSelect, undefined);
  assert.equal(HARNESSES['claude-code'].capabilities.modelSelect, undefined);
});

test('doctor prints OVERRIDE role=<r> family=<f> for a role whose family is overridden', withDir(async (dir) => {
  const repo = join(dir, 'repo');
  await mkdir(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const env = { RTW_CONFIG_DIR: join(dir, 'cfg') };
  await mkdir(env.RTW_CONFIG_DIR);
  await writeFile(join(env.RTW_CONFIG_DIR, 'harness.json'), JSON.stringify(base({ chief: { mode: 'dispatch', harness: 'codex', model: 'model-chief', familyOverride: 'test: chief on codex' } })));
  const { lines } = await doctorReport({ repo, env, home: dir });
  assert.ok(lines.includes('OVERRIDE role=chief family=codex'), lines.join('\n'));
}));
