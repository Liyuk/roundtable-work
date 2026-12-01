// RT-P3 roster (#553): the host shell uses the seven standing roles, and every legacy alias maps to its canonical role.
// Fixtures only: fake pi on PATH, a scratch host copy with its own config.env. No network, no real harness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLE_ALIASES, ROLES } from '../../runtime/lib/routing.mjs';

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['releases', 'test', 'deploy', 'config.env', 'state', 'logs', 'locks', 'status.tsv']);
const MAIN = 'main-model';
const VERIFY = 'verify-model';
const FAKE_PI = `#!/usr/bin/env bash
echo "$(basename "$0") $*" >> "$FAKE_MODEL_LOG"
printf 'Verdict: pass\\nno findings\\n'
`;
const readLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : []);

// host/ copied as <base>/host (RT_HOME) next to <base>/runtime, so host/bin reaches runtime/lib as in the repo.
function sandbox(t, extraConfig = '') {
  const base = mkdtempSync(join(tmpdir(), 'rt-roster-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'host');
  mkdirSync(root);
  for (const name of readdirSync(hostDir)) {
    if (!SKIP.has(name)) cpSync(join(hostDir, name), join(root, name), { recursive: true });
  }
  cpSync(join(hostDir, '..', 'runtime'), join(base, 'runtime'), { recursive: true });
  writeFileSync(join(root, 'config.env'), `RT_HARNESS=pi\nRT_MODEL=${MAIN}\nRT_DECIDER_MODEL=${VERIFY}\nRT_XCHECK_MODEL=xcheck-model\n${extraConfig}`);
  const fakebin = join(base, 'fakebin');
  mkdirSync(fakebin);
  writeFileSync(join(fakebin, 'pi'), FAKE_PI, { mode: 0o755 });
  // rt-delegate uses GNU timeout; macOS runners have none, so a pass-through stand-in drops its options and duration.
  if (spawnSync('sh', ['-c', 'command -v timeout']).status !== 0) {
    writeFileSync(join(fakebin, 'timeout'), '#!/bin/sh\nwhile case "$1" in -*) true;; *) false;; esac; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  }
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RT_|GH_|GITHUB_)/.test(k)));
  // Routing only: RT_AGENT_SANDBOX=0 runs the fake pi directly (bwrap is Linux-only; the sandbox has its own tests in sandbox.test.mjs).
  const env = { ...inherited, PATH: `${fakebin}:${process.env.PATH}`, RT_HOME: root, RT_AGENT_SANDBOX: '0', FAKE_MODEL_LOG: join(base, 'model.log') };
  const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', timeout: 30_000, ...opts });
  const wd = join(base, 'wd');
  mkdirSync(wd);
  const card = join(base, 'card.md');
  writeFileSync(card, 'assignment\n');
  return { root, wd, card, run, modelCalls: () => readLines(env.FAKE_MODEL_LOG) };
}

test('rt-agent --routing-facts lists exactly the seven standing roles', (t) => {
  const r = sandbox(t).run('bin/rt-agent', ['--routing-facts']);
  assert.equal(r.status, 0, r.stderr);
  const listed = [...r.stdout.matchAll(/^- ([a-z]+): /gm)].map((m) => m[1]).filter((name) => name !== 'harness');
  assert.deepEqual(listed, ROLES);
});

const DECIDER_TIER = new Set(['verifier', 'security']);   // ordinary fixer rounds are on the development tier (policy.md)

test('rt-agent --model gives each standing role its model; verifier and security use the decider model', (t) => {
  const { run } = sandbox(t);
  const modelOf = (role) => run('bin/rt-agent', ['--model', role]).stdout.trim();
  for (const role of ROLES) {
    const expected = DECIDER_TIER.has(role) ? VERIFY : MAIN;
    assert.equal(modelOf(role), expected, role);
  }
});

test('every legacy alias in ROLE_ALIASES resolves to the model of its canonical role (opus-fix is the escalation tier)', (t) => {
  const { run } = sandbox(t);
  for (const [alias, role] of Object.entries(ROLE_ALIASES)) {
    if (alias === 'opus-fix') continue;   // rt-agent opus-fix: fixer permissions, decider-tier model (tested below)
    const r = run('bin/rt-agent', ['--model', alias]);
    assert.equal(r.status, 0, `${alias}: ${r.stderr}`);
    assert.equal(r.stdout.trim(), run('bin/rt-agent', ['--model', role]).stdout.trim(), alias);
  }
});

test('an unknown role name exits 2 in rt-agent and rt-delegate', (t) => {
  const { run, wd, card, modelCalls } = sandbox(t);
  assert.equal(run('bin/rt-agent', ['--model', 'nosuch']).status, 2);
  assert.equal(run('bin/rt-delegate', ['nosuch', card, wd]).status, 2);
  assert.deepEqual(modelCalls(), []);
});

test('rt-delegate accepts the seven roles and every legacy alias', (t) => {
  const { run, wd, card } = sandbox(t);
  for (const role of [...ROLES, ...Object.keys(ROLE_ALIASES)]) {
    const r = run('bin/rt-delegate', [role, card, wd]);
    const agentErr = () => { const d = join(wd, '..', 'host', 'logs', 'delegate'); return existsSync(d) ? readdirSync(d).filter(f => f.endsWith('.agent')).map(f => readFileSync(join(d, f), 'utf8')).join('') : ''; };
    assert.equal(r.status, 0, `${role}: ${r.stderr}\n${r.status === 0 ? '' : agentErr()}`);
  }
});

test('a verifier call is a fresh session (no session, no edit tools) on the decider model; an alias routes the same way', (t) => {
  const { run, wd, modelCalls } = sandbox(t);
  const r = run('bin/rt-agent', ['decider', wd, join(wd, 'out.txt')], { input: 'judge this\n' });
  assert.equal(r.status, 0, r.stderr);
  const [call] = modelCalls();
  assert.match(call, /--model verify-model/);
  assert.match(call, /--no-session --exclude-tools edit,write/);
});

test('pi ordinary fixer runs on RT_MODEL; the escalation round (opus-fix) runs as fixer on RT_DECIDER_MODEL', (t) => {
  const { run, wd, modelCalls } = sandbox(t);
  for (const role of ['fixer', 'opus-fix']) {
    const r = run('bin/rt-agent', [role, wd, join(wd, `${role}.txt`)], { input: 'fix this\n' });
    assert.equal(r.status, 0, r.stderr);
  }
  const [fixer, escalation] = modelCalls();
  assert.match(fixer, new RegExp(`--model ${MAIN}`));
  assert.match(escalation, /--model verify-model/);
  for (const call of [fixer, escalation]) {   // same fixer permissions: edit tools kept
    assert.match(call, /--no-session/);
    assert.doesNotMatch(call, /--exclude-tools/);
  }
  assert.equal(run('bin/rt-agent', ['--model', 'fixer']).stdout.trim(), MAIN);
  assert.equal(run('bin/rt-agent', ['--model', 'opus-fix']).stdout.trim(), VERIFY);
});

test('RT_PI_MODEL_OPUS_FIX applies to the escalation round only; RT_PI_MODEL_FIXER to ordinary fixer only', (t) => {
  const esc = sandbox(t, 'RT_PI_MODEL_OPUS_FIX=escalation-model\n').run;
  assert.equal(esc('bin/rt-agent', ['--model', 'opus-fix']).stdout.trim(), 'escalation-model');
  assert.equal(esc('bin/rt-agent', ['--model', 'fixer']).stdout.trim(), MAIN);
  const fix = sandbox(t, 'RT_PI_MODEL_FIXER=fix-model\n').run;
  assert.equal(fix('bin/rt-agent', ['--model', 'fixer']).stdout.trim(), 'fix-model');
  assert.equal(fix('bin/rt-agent', ['--model', 'opus-fix']).stdout.trim(), VERIFY);
  const codex = sandbox(t, 'RT_HARNESS=codex\nRT_CODEX_MODEL=codex-default\nRT_CODEX_MODEL_OPUS_FIX=codex-esc\n').run;
  assert.equal(codex('bin/rt-agent', ['--model', 'opus-fix']).stdout.trim(), 'codex-esc');
  assert.equal(codex('bin/rt-agent', ['--model', 'fixer']).stdout.trim(), 'codex-default');
  const codexPlain = sandbox(t, 'RT_HARNESS=codex\nRT_CODEX_MODEL=codex-default\n').run;
  assert.equal(codexPlain('bin/rt-agent', ['--model', 'opus-fix']).stdout.trim(), 'codex-default');
});

test('legacy per-role pi keys are honored for the canonical role', (t) => {
  const cases = { RT_PI_MODEL_DECIDER: 'verifier', RT_PI_MODEL_THREAT: 'security',
    RT_PI_MODEL_EXPLOIT: 'security', RT_PI_MODEL_ACCEPTOR: 'verifier', RT_PI_MODEL_XCHECK: 'reviewer' };
  for (const [key, role] of Object.entries(cases)) {
    const { run } = sandbox(t, `${key}=legacy-model\n`);
    assert.equal(run('bin/rt-agent', ['--model', role]).stdout.trim(), 'legacy-model', key);
  }
});

test('legacy per-role codex keys are honored for the canonical role', (t) => {
  const cases = { RT_CODEX_MODEL_DECIDER: 'verifier', RT_CODEX_MODEL_THREAT: 'security' };
  for (const [key, role] of Object.entries(cases)) {
    const { run } = sandbox(t, `RT_HARNESS=codex\nRT_CODEX_MODEL=codex-default\n${key}=legacy-model\n`);
    assert.equal(run('bin/rt-agent', ['--model', role]).stdout.trim(), 'legacy-model', key);
    assert.equal(run('bin/rt-agent', ['--model', 'developer']).stdout.trim(), 'codex-default', key);
  }
});

test('the canonical per-role key wins over a legacy key when both are set', (t) => {
  const { run } = sandbox(t, 'RT_PI_MODEL_DECIDER=legacy-verify\nRT_PI_MODEL_VERIFIER=canon-verify\n'
    + 'RT_PI_MODEL_THREAT=legacy-sec\nRT_PI_MODEL_SECURITY=canon-sec\n');
  assert.equal(run('bin/rt-agent', ['--model', 'security']).stdout.trim(), 'canon-sec');
  assert.equal(run('bin/rt-agent', ['--model', 'verifier']).stdout.trim(), 'canon-verify');
  const codex = sandbox(t, 'RT_HARNESS=codex\nRT_CODEX_MODEL_SECURITY=canon-sec\nRT_CODEX_MODEL_THREAT=legacy-sec\n').run;
  assert.equal(codex('bin/rt-agent', ['--model', 'security']).stdout.trim(), 'canon-sec');
});
