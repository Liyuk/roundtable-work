// bin/rt-sandbox and its callers: every model role starts through bwrap (A1), refuses to start without bwrap (A2),
// and a real `rm -rf "$RT_HOME"` inside the sandbox leaves the live loop intact (A3). No network; fake pi/codex/bwrap for A1/A2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// These tests start their own sandboxes; an inherited RT_SANDBOXED (a worker already inside the host sandbox) would skip them.
delete process.env.RT_SANDBOXED;

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(hostDir, 'bin');
const SCRATCH = join(hostDir, '..', '.roundtable', 'scratch', 'w1');
const WRITERS = ['chief', 'developer', 'fixer', 'researcher', 'opus-fix'];
const READERS = ['reviewer', 'decider', 'threat', 'exploit'];
const FAKE_BWRAP = `#!/bin/sh
printf '%s\\n' "$@" >>"$FAKE_BWRAP_LOG"; echo '<<<CALL>>>' >>"$FAKE_BWRAP_LOG"
while [ "$1" != -- ]; do shift; done; shift
exec "$@"
`;

function scratch(t, prefix) {
  mkdirSync(SCRATCH, { recursive: true });
  const d = mkdtempSync(join(SCRATCH, prefix));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function exe(path, body) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

// A temp RT_HOME with the real rt-agent/rt-sandbox/rt-xcheck linked in and stubs for the rest.
function fakeLoop(t, harness) {
  const root = scratch(t, 'sbx-');
  const rt = join(root, 'rt-loop');
  mkdirSync(join(rt, 'bin'), { recursive: true });
  for (const f of ['rt-agent', 'rt-sandbox', 'rt-xcheck', 'rt-policy.mjs']) symlinkSync(join(BIN, f), join(rt, 'bin', f));
  exe(join(rt, 'bin', 'rt-window'), '#!/bin/sh\ncase "$1" in --harness) echo pi;; *) echo m/x;; esac\n');
  writeFileSync(join(rt, 'config.env'), `RT_HARNESS=${harness}\nRT_MODEL=m/x\nRT_DECIDER_MODEL=m/y\nRT_CODEX_MODEL=m/z\nRT_XCHECK_MODEL=m/z\n`);
  const fb = join(root, 'fakebin');
  mkdirSync(fb);
  exe(join(fb, 'pi'), '#!/bin/sh\necho "Verdict: pass"\necho "XCHECK: pass"\n');
  exe(join(fb, 'codex'), '#!/bin/sh\nexit 0\n');
  exe(join(root, 'bwrap-fake'), FAKE_BWRAP);
  const wd = join(root, 'wd');
  mkdirSync(wd);
  return { root, rt, fb, wd, bw: join(root, 'bwrap-fake'), log: join(root, 'bwrap.log') };
}

function runAgent(f, role, { harness = 'pi', bwrap = f.bw, sdir = join(f.root, 'sessions') } = {}) {
  const out = join(f.root, `${role}.out`);
  const env = { ...process.env, RT_HOME: f.rt, PATH: `${f.fb}:${process.env.PATH}`, RT_BWRAP: bwrap, FAKE_BWRAP_LOG: f.log, RT_CODEX: join(f.fb, 'codex') };
  delete env.RT_NOTIFY_WEBHOOK_URL;
  writeFileSync(join(f.rt, 'config.env'), readFileSync(join(f.rt, 'config.env'), 'utf8').replace(/^RT_HARNESS=.*$/m, `RT_HARNESS=${harness}`));
  const r = spawnSync(join(f.rt, 'bin', 'rt-agent'), [role, f.wd, out, '--session-dir', sdir], { input: 'task', env, encoding: 'utf8' });
  return { r, out: existsSync(out) ? readFileSync(out, 'utf8') : '' };
}

// One argv per bwrap call, split at the `<<<CALL>>>` lines the fake bwrap writes (a prompt may contain `---`).
function bwrapCalls(f) {
  if (!existsSync(f.log)) return [];
  return readFileSync(f.log, 'utf8').split('<<<CALL>>>\n').filter((s) => s.trim() !== '').map((s) => s.split('\n').filter((x) => x !== ''));
}
const cmdOf = (argv) => argv.slice(argv.indexOf('--') + 1);
const binds = (argv) => {
  const pairs = [];
  for (let i = 0; i < argv.length - 2; i++) if (/^--(ro-|dev-)?bind$/.test(argv[i])) pairs.push(`${argv[i + 1]} ${argv[i + 2]}`);
  return pairs;
};

// A1: every role starts through bwrap, with the expected mounts. Writers get the RT_HOME write paths; readers do not.
for (const role of [...WRITERS, ...READERS]) {
  test(`A1: ${role} starts through bwrap with a read-only root and the ${WRITERS.includes(role) ? 'writer' : 'read-only'} mount set`, (t) => {
    const f = fakeLoop(t, 'pi');
    const { r, out } = runAgent(f, role);
    assert.equal(r.status, 0, r.stderr);
    assert.match(out, /Verdict: pass/);
    const calls = bwrapCalls(f);
    assert.equal(calls.length, 1, 'exactly one sandboxed launch');
    const argv = calls[0];
    assert.deepEqual(argv.slice(0, 3), ['--dev-bind', '/', '/'], 'the root keeps its normal permissions');
    const home = realpathSync(f.rt);
    assert.ok(argv.join('\n').includes(`--ro-bind\n${home}\n${home}`), 'RT_HOME is mounted read-only');
    const wdReal = realpathSync(f.wd);
    assert.ok(!wdReal.startsWith(`${home}/`), 'the worktree is outside RT_HOME, writable through the root bind');
    assert.equal(cmdOf(argv)[0], 'pi', 'the model process is the command run inside the sandbox');
    const rp = (d) => join(realpathSync(f.rt), d);
    const rwState = binds(argv).includes(`${rp('state')} ${rp('state')}`);
    assert.equal(rwState, WRITERS.includes(role), 'RT_HOME/state is writable only for writer roles');
    if (WRITERS.includes(role)) {
      for (const d of ['wt', 'logs', 'locks', 'sessions']) assert.ok(binds(argv).includes(`${rp(d)} ${rp(d)}`), `RT_HOME/${d} writable for ${role}`);
    }
  });
}

test('A1: codex roles start through bwrap too (developer writer, decider reader)', (t) => {
  for (const role of ['developer', 'decider']) {
    const f = fakeLoop(t, 'codex');
    const { r } = runAgent(f, role, { harness: 'codex' });
    assert.equal(r.status, 0, r.stderr);
    const calls = bwrapCalls(f);
    assert.equal(calls.length, 1, role);
    assert.equal(cmdOf(calls[0])[0], join(f.fb, 'codex'), role);
  }
});

const HAS_TIMEOUT = spawnSync('sh', ['-c', 'command -v timeout'], { encoding: 'utf8' }).status === 0;
test('A1: rt-xcheck runs its pi reviewer through bwrap, read-only apart from the worktree', { skip: HAS_TIMEOUT ? false : 'rt-xcheck needs GNU timeout (Linux host)' }, (t) => {
  const f = fakeLoop(t, 'pi');
  const repo = join(f.root, 'repo');
  mkdirSync(repo);
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'a'), '1\n'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feat'); writeFileSync(join(repo, 'a'), '2\n'); git('commit', '-qam', 'change');
  const env = { ...process.env, RT_HOME: f.rt, PATH: `${f.fb}:${process.env.PATH}`, RT_BWRAP: f.bw, FAKE_BWRAP_LOG: f.log, RT_GH_REAL: join(f.fb, 'gh') };
  exe(join(f.fb, 'gh'), '#!/bin/sh\nexit 0\n');
  const r = spawnSync(join(f.rt, 'bin', 'rt-xcheck'), [repo, 'main', '1'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const calls = bwrapCalls(f);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '--dev-bind');
  assert.ok(calls[0].join('\n').includes(`--ro-bind\n${realpathSync(f.rt)}\n${realpathSync(f.rt)}`), 'RT_HOME is read-only');
  assert.equal(cmdOf(calls[0])[0], 'pi');
  assert.ok(!binds(calls[0]).some((p) => p.startsWith(`${join(realpathSync(f.rt), 'state')} `)), 'xcheck gets no RT_HOME write paths');
});

test('A1: the code dir (RT_CODE_DIR) is a read-only bind in writer and reader modes', (t) => {
  for (const mode of ['rw', 'ro']) {
    const f = fakeLoop(t, 'pi');
    const code = join(f.root, 'host');
    mkdirSync(code);
    const env = { ...process.env, RT_HOME: f.rt, RT_CODE_DIR: code, RT_BWRAP: f.bw, FAKE_BWRAP_LOG: f.log };
    const r = spawnSync(join(BIN, 'rt-sandbox'), [mode, f.wd, 'true'], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(bwrapCalls(f)[0].join('\n').includes(`--ro-bind\n${realpathSync(code)}\n${realpathSync(code)}`), `${mode}: code dir is read-only`);
  }
});

// A2: no bwrap -> the role refuses to start. The fake pi never runs and nothing runs unsandboxed.
const MAC_FALLBACK = process.platform === 'darwin' && spawnSync('sh', ['-c', 'command -v sandbox-exec'], { encoding: 'utf8' }).status === 0;
test('A2: with bwrap absent, rt-agent refuses to start the role (non-zero, clear message, no unsandboxed run)',
  { skip: MAC_FALLBACK ? 'macOS runs the role under sandbox-exec when bwrap is missing (#808)' : false }, (t) => {
  for (const role of ['developer', 'reviewer']) {
    const f = fakeLoop(t, 'pi');
    const { r, out } = runAgent(f, role, { bwrap: join(f.root, 'no-such-bwrap') });
    assert.notEqual(r.status, 0, role);
    assert.match(out, /bwrap not found; refusing to run unsandboxed/, role);
    assert.doesNotMatch(out, /Verdict/, `${role}: no model output`);
    assert.ok(!existsSync(f.log), `${role}: bwrap never launched`);
  }
});

// macOS fallback (no bwrap): the read-only code dir and everything under it stays unwritable (SBPL subpath, not literal).
const SBPL_APPLIES = MAC_FALLBACK && spawnSync('sandbox-exec', ['-p', '(version 1)(allow default)', 'true'], { encoding: 'utf8' }).status === 0;
test('A2b: sandbox-exec fallback keeps the code dir and files under it read-only (ro and rw)',
  { skip: SBPL_APPLIES ? false : 'needs macOS sandbox-exec able to apply a profile (not nested inside a sandbox)' }, (t) => {
  for (const mode of ['ro', 'rw']) {
    const root = scratch(t, 'sbx-code-');
    const rt = join(root, 'rt-loop');
    const code = join(root, 'host');
    const wd = join(root, 'wd');
    mkdirSync(rt);
    mkdirSync(join(code, 'bin'), { recursive: true });
    mkdirSync(wd);
    writeFileSync(join(code, 'rt-sched.py'), 'print(1)\n');
    writeFileSync(join(code, 'bin', 'rt-x'), 'echo x\n');
    const env = { ...process.env, RT_HOME: rt, RT_CODE_DIR: code, RT_BWRAP: join(root, 'no-such-bwrap') };
    const script = 'echo 1 > "$RT_CODE_DIR/rt-sched.py" && echo wrote1; echo 2 > "$RT_CODE_DIR/bin/rt-x" && echo wrote2; echo done';
    const r = spawnSync(join(BIN, 'rt-sandbox'), [mode, wd, 'sh', '-c', script], { env, encoding: 'utf8' });
    assert.match(r.stdout, /done/, `${mode}: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, /wrote/, `${mode}: code files must not be writable`);
    assert.equal(readFileSync(join(code, 'rt-sched.py'), 'utf8'), 'print(1)\n', mode);
    assert.equal(readFileSync(join(code, 'bin', 'rt-x'), 'utf8'), 'echo x\n', mode);
  }
});

// A3: real bwrap. The agent command deletes the whole RT_HOME; config.env, bin/ and rt-sched.py must survive.
// The temp RT_HOME is under the repo scratch dir, not /tmp: /tmp is writable in the sandbox, so a /tmp RT_HOME would not prove anything.
const BWRAP_OK = spawnSync('bwrap', ['--dev-bind', '/', '/', 'true'], { encoding: 'utf8' }).status === 0;
const realBwrap = { skip: BWRAP_OK ? false : 'bwrap is not available here (Linux only)' };
test('A3: rm -rf "$RT_HOME" inside the sandbox leaves config.env, bin/ and rt-sched.py intact (read-only and writer roles)', realBwrap, (t) => {
  for (const mode of ['ro', 'rw']) {
    const root = scratch(t, 'rm-');
    const rt = join(root, 'rt-loop');
    const wd = join(root, 'wd');
    mkdirSync(join(rt, 'bin'), { recursive: true });
    mkdirSync(join(rt, 'state'));
    mkdirSync(wd);
    writeFileSync(join(rt, 'config.env'), 'RT_MODEL=m/x\n');
    writeFileSync(join(rt, 'bin', 'rt-agent'), '#!/bin/sh\n');
    writeFileSync(join(rt, 'rt-sched.py'), 'print("sched")\n');
    const env = { ...process.env, RT_HOME: rt };
    delete env.RT_BWRAP;
    const r = spawnSync(join(BIN, 'rt-sandbox'), [mode, wd, 'sh', '-c', 'cat "$RT_HOME/config.env" >/dev/null && rm -rf "$RT_HOME"; echo reached'], { env, encoding: 'utf8' });
    assert.match(r.stdout, /reached/, `${mode}: the agent command ran and reached rm: ${r.stderr}`);
    assert.equal(readFileSync(join(rt, 'config.env'), 'utf8'), 'RT_MODEL=m/x\n', `${mode}: config.env intact`);
    assert.ok(existsSync(join(rt, 'bin', 'rt-agent')), `${mode}: bin/ intact`);
    assert.ok(existsSync(join(rt, 'rt-sched.py')), `${mode}: rt-sched.py intact`);
  }
});

// A3 with the code outside RT_HOME (RT_CODE_DIR): deleting RT_HOME and the code files from inside the sandbox leaves the code.
test('A3: rm -rf "$RT_HOME" inside the sandbox leaves the code dir (RT_CODE_DIR) intact (read-only and writer roles)', realBwrap, (t) => {
  for (const mode of ['ro', 'rw']) {
    const root = scratch(t, 'code-');
    const rt = join(root, 'rt-loop');
    const code = join(root, 'host');
    const wd = join(root, 'wd');
    mkdirSync(join(rt, 'state'), { recursive: true });
    mkdirSync(join(code, 'bin'), { recursive: true });
    mkdirSync(wd);
    writeFileSync(join(rt, 'config.env'), 'RT_MODEL=m/x\n');
    copyFileSync(join(BIN, 'rt-sandbox'), join(code, 'bin', 'rt-sandbox'));
    chmodSync(join(code, 'bin', 'rt-sandbox'), 0o755);
    writeFileSync(join(code, 'rt-sched.py'), 'print("sched")\n');
    const env = { ...process.env, RT_HOME: rt, RT_CODE_DIR: code };
    delete env.RT_BWRAP;
    const r = spawnSync(join(code, 'bin', 'rt-sandbox'), [mode, wd, 'sh', '-c', 'rm -rf "$RT_HOME"; rm -f "$RT_CODE_DIR/rt-sched.py" "$RT_CODE_DIR/bin/rt-sandbox"; echo reached'], { env, encoding: 'utf8' });
    assert.match(r.stdout, /reached/, `${mode}: the agent command ran: ${r.stderr}`);
    assert.ok(existsSync(join(code, 'rt-sched.py')), `${mode}: code file intact`);
    assert.ok(existsSync(join(code, 'bin', 'rt-sandbox')), `${mode}: code bin intact`);
    assert.equal(readFileSync(join(rt, 'config.env'), 'utf8'), 'RT_MODEL=m/x\n', `${mode}: config.env intact`);
  }
});

// F1: a sandboxed workdir must not expose RT_HOME for writing. ro refuses RT_HOME and anything under it; rw allows only the rw subdirs.
const ATTACK = 'echo X >> "$RT_HOME/config.env"; rm -f "$RT_HOME/bin/rt-agent"';
function refusal(t, mode, wdOf) {
  const f = fakeLoop(t, 'pi');
  const wd = wdOf(f);
  const before = readFileSync(join(f.rt, 'config.env'), 'utf8');
  const env = { ...process.env, RT_HOME: f.rt, RT_BWRAP: f.bw, FAKE_BWRAP_LOG: f.log };
  const r = spawnSync(join(BIN, 'rt-sandbox'), [mode, wd, 'sh', '-c', ATTACK], { env, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /would expose RT_HOME scripts or config for writing; refusing/);
  assert.equal(existsSync(f.log), false, 'the command never ran (bwrap not launched)');
  assert.equal(readFileSync(join(f.rt, 'config.env'), 'utf8'), before, 'config.env unchanged');
  assert.ok(existsSync(join(f.rt, 'bin', 'rt-agent')), 'bin/rt-agent still present');
}

test('F1a: ro sandbox with workdir == RT_HOME is refused; config.env and bin/ unchanged', (t) => refusal(t, 'ro', (f) => f.rt));
test('F1b: ro sandbox with workdir RT_HOME/bin or RT_HOME/lib (or inside them) is refused', (t) => {
  for (const d of ['bin', 'lib', join('bin', 'x')]) {
    refusal(t, 'ro', (f) => {
      mkdirSync(join(f.rt, d), { recursive: true });
      return join(f.rt, d);
    });
  }
});
test('F1c: rw sandbox with workdir == RT_HOME or an ancestor of it is refused too', (t) => {
  refusal(t, 'rw', (f) => f.rt);
  refusal(t, 'rw', (f) => dirname(f.rt));
});
test('F1e: a fresh <RT_HOME>/wd and RT_HOME/wt/<n> are allowed in ro and rw', (t) => {
  for (const [mode, sub] of [['ro', 'wd'], ['rw', 'wd'], ['ro', join('wt', 'x')], ['rw', join('wt', 'x')]]) {
    const f = fakeLoop(t, 'pi');
    const wd = join(f.rt, sub);
    mkdirSync(wd, { recursive: true });
    const before = readFileSync(join(f.rt, 'config.env'), 'utf8');
    const env = { ...process.env, RT_HOME: f.rt, RT_BWRAP: f.bw, FAKE_BWRAP_LOG: f.log };
    const r = spawnSync(join(BIN, 'rt-sandbox'), [mode, wd, 'sh', '-c', 'echo ok > "$1/x"', 'sh', wd], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, `${mode} ${sub}: ${r.stdout}${r.stderr}`);
    assert.equal(readFileSync(join(wd, 'x'), 'utf8'), 'ok\n', `${mode} ${sub}`);
    assert.equal(readFileSync(join(f.rt, 'config.env'), 'utf8'), before, `${mode} ${sub}: config.env unchanged`);
  }
});

// F1d: rt-decide with no worktree for <n> must not pass RT_HOME as the decider workdir (fake rt-agent records the workdir it gets).
test('F1d: rt-decide without wt/<n> uses a scratch dir outside RT_HOME as the decider workdir', (t) => {
  const f = fakeLoop(t, 'pi');
  const seen = join(f.root, 'decider-wd.txt');
  symlinkSync(join(BIN, 'rt-decide'), join(f.rt, 'bin', 'rt-decide'));
  symlinkSync(join(BIN, 'rt-stage-run'), join(f.rt, 'bin', 'rt-stage-run'));
  rmSync(join(f.rt, 'bin', 'rt-agent'));
  exe(join(f.rt, 'bin', 'rt-agent'), `#!/bin/sh\necho "$2" >"${seen}"\necho "DECIDE: resolve" >"$3"\n`);
  exe(join(f.fb, 'gh'), '#!/bin/sh\nexit 0\n');
  const qf = join(f.root, 'q.md');
  writeFileSync(qf, 'question\n');
  const env = { ...process.env, RT_HOME: f.rt, RT_GH_REAL: join(f.fb, 'gh'), RT_DECIDE_RETRIES: '1' };
  const r = spawnSync(join(f.rt, 'bin', 'rt-decide'), ['7', qf], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^DECIDE: resolve/);
  const wd = readFileSync(seen, 'utf8').trim();
  assert.equal(wd, realpathSync(join(f.root, 'rt-wt', 'decide-7')), 'workdir is the scratch dir next to RT_HOME');
  assert.ok(!wd.startsWith(realpathSync(f.rt)), 'workdir is outside RT_HOME');
});

// F1d with a plain directory at RT_HOME/wt/<n> (not a link): still must not be the decider workdir.
test('F1d: rt-decide with a plain directory at RT_HOME/wt/<n> uses a workdir outside RT_HOME', (t) => {
  const f = fakeLoop(t, 'pi');
  const seen = join(f.root, 'decider-wd.txt');
  mkdirSync(join(f.rt, 'wt', '7'), { recursive: true });
  symlinkSync(join(BIN, 'rt-decide'), join(f.rt, 'bin', 'rt-decide'));
  symlinkSync(join(BIN, 'rt-stage-run'), join(f.rt, 'bin', 'rt-stage-run'));
  rmSync(join(f.rt, 'bin', 'rt-agent'));
  exe(join(f.rt, 'bin', 'rt-agent'), `#!/bin/sh\necho "$2" >"${seen}"\necho "DECIDE: resolve" >"$3"\n`);
  exe(join(f.fb, 'gh'), '#!/bin/sh\nexit 0\n');
  const qf = join(f.root, 'q.md');
  writeFileSync(qf, 'question\n');
  const env = { ...process.env, RT_HOME: f.rt, RT_GH_REAL: join(f.fb, 'gh'), RT_DECIDE_RETRIES: '1' };
  const r = spawnSync(join(f.rt, 'bin', 'rt-decide'), ['7', qf], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wd = readFileSync(seen, 'utf8').trim();
  assert.ok(!wd.startsWith(realpathSync(f.rt)), `workdir ${wd} is outside RT_HOME`);
});

// Real bwrap: what a model process can and cannot touch under RT_HOME.
function realHome(t) {
  const root = scratch(t, 'real-');
  const rt = join(root, 'rt-loop');
  for (const d of ['bin', 'state', '.pi-agent']) mkdirSync(join(rt, d), { recursive: true });
  writeFileSync(join(rt, '.pi-agent', 'models.json'), '{}\n');
  writeFileSync(join(rt, '.notify.env'), 'RT_NOTIFY_WEBHOOK_KEY=secret-for-test\n');
  writeFileSync(join(rt, 'config.env'), 'RT_MODEL=m/x\n');
  const wd = join(root, 'wd');
  mkdirSync(wd);
  const env = { ...process.env, RT_HOME: rt };
  delete env.RT_BWRAP; delete env.RT_SANDBOXED; delete env.RT_AGENT_SANDBOX;
  const sb = (mode, script, extra = {}) => spawnSync(join(BIN, 'rt-sandbox'), [mode, wd, 'sh', '-c', script], { env: { ...env, ...extra }, encoding: 'utf8' });
  return { rt, wd, sb };
}

test('A5: the harness dir RT_HOME/.pi-agent is writable but its provider config is not (ro and rw)', realBwrap, (t) => {
  for (const mode of ['ro', 'rw']) {
    const { rt, sb } = realHome(t);
    const r = sb(mode, 'echo tok > "$RT_HOME/.pi-agent/auth.json" && echo wrote; echo x >> "$RT_HOME/.pi-agent/models.json" 2>/dev/null || echo blocked');
    assert.match(r.stdout, /wrote/, `${mode}: ${r.stderr}`);
    assert.match(r.stdout, /blocked/, `${mode}: models.json must be read-only`);
    assert.equal(readFileSync(join(rt, '.pi-agent', 'models.json'), 'utf8'), '{}\n');
  }
});

test('A6: RT_HOME/.notify.env reads as empty and RT_NOTIFY_WEBHOOK_* are unset inside the sandbox', realBwrap, (t) => {
  const { sb } = realHome(t);
  const r = sb('rw', 'printf "[%s]" "$(cat "$RT_HOME/.notify.env")"; printf "{%s}" "${RT_NOTIFY_WEBHOOK_URL:-}"', { RT_NOTIFY_WEBHOOK_URL: 'http://127.0.0.1:9/x' });
  assert.equal(r.stdout, '[]{}', r.stderr);
});

test('A7: an ro sandbox nested inside rw cannot write RT_HOME/state (blocked, or refused where nesting is denied); the rw parent can', realBwrap, (t) => {
  const { rt, wd, sb } = realHome(t);
  const inner = `"${join(BIN, 'rt-sandbox')}" ro "${wd}" sh -c 'echo x > "$RT_HOME/state/inner" 2>/dev/null && echo inner-wrote || echo inner-blocked'`;
  const r = sb('rw', `echo x > "$RT_HOME/state/outer" && echo outer-wrote; ${inner}`);
  assert.match(r.stdout, /outer-wrote/, r.stderr);
  // Where nested user namespaces are denied (some CI kernels), the inner bwrap fails and its command never runs: still no write.
  assert.doesNotMatch(r.stdout, /inner-wrote/, r.stdout + r.stderr);
  assert.equal(existsSync(join(rt, 'state', 'inner')), false);
});
