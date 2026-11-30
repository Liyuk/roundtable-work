import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLES } from '../../runtime/lib/routing.mjs';
import { DEFAULT_MODEL_FAMILY } from '../../runtime/lib/claude-code-native.mjs';
import { dispatchTarget, nativeLaunch, validateModes } from '../../runtime/lib/harness.mjs';

// Settings tables are validated in memory: the seams under test are validateModes, dispatchTarget and nativeLaunch.
const base = (roles = {}, mainSession = 'claude-code') => ({ version: 1, defaultMode: 'native', mainSession, roles, implementerRole: 'developer', deny: [] });
const CAPABLE = { nativeSubagents: true };
const NO_PATH = { PATH: '' };
const DESIGN = DEFAULT_MODEL_FAMILY.chief;
const EXEC = DEFAULT_MODEL_FAMILY.developer;

test('a native role on a Claude Code main session is launched as a subagent spec: role, model family, prompt', () => {
  const config = validateModes(base());
  assert.deepEqual(nativeLaunch({ config, role: 'chief', prompt: 'P', capability: CAPABLE }), { role: 'chief', model: DESIGN, prompt: 'P' });
  assert.deepEqual(nativeLaunch({ config, role: 'developer', prompt: 'Q', capability: CAPABLE }), { role: 'developer', model: EXEC, prompt: 'Q' });
});

test('default model families: chief and researcher on the design family; developer, fixer, reviewer, verifier, security on the execution family', () => {
  const config = validateModes(base());
  assert.notEqual(DESIGN, EXEC);
  for (const role of ROLES) {
    const expected = ['chief', 'researcher'].includes(role) ? DESIGN : EXEC;
    assert.equal(DEFAULT_MODEL_FAMILY[role], expected, role);
    assert.equal(nativeLaunch({ config, role, prompt: 'P', capability: CAPABLE }).model, expected, role);
  }
});

test('an explicit model in a native row overrides the default', () => {
  const config = validateModes(base({ developer: { mode: 'native', model: 'model-override' } }));
  assert.equal(nativeLaunch({ config, role: 'developer', prompt: 'P', capability: CAPABLE }).model, 'model-override');
  assert.equal(nativeLaunch({ config, role: 'chief', prompt: 'P', capability: CAPABLE }).model, DESIGN);
});

test('a native row may override the model only under a Claude Code main session; it may never name a harness', () => {
  assert.throws(() => validateModes(base({ developer: { mode: 'native', model: '' } })), /native model must be a non-empty model family/);
  assert.throws(() => validateModes(base({ developer: { mode: 'native', harness: 'pi' } })), /is native and must not name a harness or model/);
  assert.throws(() => validateModes(base({ developer: { mode: 'native', model: 'model-exec' } }, 'host-agent')), /is native and must not name a harness or model/);
});

test('a dispatch role is refused by the native adapter and spawns nothing', () => {
  const config = validateModes(base({ developer: { mode: 'dispatch', harness: 'pi', model: 'model-dev' } }));
  assert.throws(() => nativeLaunch({ config, role: 'developer', prompt: 'P', capability: CAPABLE }), /role "developer" is dispatch/);
});

test('an undeclared dispatch is still a hard error: a native role cannot be dispatched, and no row can dispatch to Claude Code', () => {
  const config = validateModes(base());
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: NO_PATH }), /role "developer" is native/);
  assert.throws(() => validateModes(base({ developer: { mode: 'dispatch', harness: 'claude-code', model: 'model-exec' } })), /in-process claude-code; use mode native/);
});

test('missing native capability fails closed: an unreported or false capability, or a host without a native adapter', () => {
  const config = validateModes(base());
  assert.throws(() => nativeLaunch({ config, role: 'chief', prompt: 'P' }), /Claude Code reports no native subagent capability/);
  assert.throws(() => nativeLaunch({ config, role: 'chief', prompt: 'P', capability: { nativeSubagents: false } }), /Claude Code reports no native subagent capability/);
  const host = validateModes(base({}, 'host-agent'));
  assert.throws(() => nativeLaunch({ config: host, role: 'chief', prompt: 'P', capability: CAPABLE }), /main session "host-agent" has no native subagent adapter/);
});

test('a main session without native subagent capability still fails at config load', () => {
  assert.throws(() => validateModes({ ...base(), mainSession: 'pi' }), /mainSession "pi" has no native subagent capability/);
});
