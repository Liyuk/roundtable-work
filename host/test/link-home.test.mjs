// host/link-home.sh (#768): a fresh loop home whose deployed files are links into the repo reports no drift.
// Local fixtures only: the repo is a temp git repo with refs/remotes/origin/main and no remote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const host = join(dirname(fileURLToPath(import.meta.url)), '..');
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const TOP = ['rt-sched.py', 'rt-work.sh', 'drift.py', 'idle_source.py', 'outbox-bridge.mjs', 'chief-prompt.md', 'policy.md'];
const BIN = readdirSync(join(host, 'bin')).map((f) => `bin/${f}`);

function git(repo, args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rt-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), home = join(root, 'rt');
  mkdirSync(home);
  cpSync(host, join(repo, 'host'), { recursive: true, filter: (src) => src !== join(host, 'test') });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['add', '-A']);
  git(repo, [...GIT, 'commit', '-q', '-m', 'host']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  return { root, repo, home };
}

function linkHome(f) {
  return spawnSync('bash', [join(f.repo, 'host', 'link-home.sh'), f.home], { encoding: 'utf8' });
}

function drifted(f) {
  const py = 'import sys, json; sys.path.insert(0, sys.argv[1]); import drift; print(json.dumps(drift.drifted(sys.argv[2], sys.argv[3])))';
  const r = spawnSync('python3', ['-I', '-c', py, join(f.repo, 'host'), f.home, f.repo], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('a fresh home built by link-home.sh reports no drift', (t) => {
  const f = fixture(t);
  const r = linkHome(f);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(drifted(f), []);
});

test('every wrapper and scheduler file in the home is a link to its repo file', (t) => {
  const f = fixture(t);
  assert.equal(linkHome(f).status, 0);
  for (const rel of [...BIN, ...TOP]) {
    const p = join(f.home, rel);
    assert.ok(lstatSync(p).isSymbolicLink(), `${rel} is a link`);
    assert.equal(readlinkSync(p), realpathSync(join(f.repo, 'host', rel)), rel);
  }
});

test('running link-home.sh twice changes nothing', (t) => {
  const f = fixture(t);
  assert.equal(linkHome(f).status, 0);
  assert.equal(linkHome(f).status, 0);
  assert.deepEqual(drifted(f), []);
});

test('a real file in the home is refused and nothing is linked or overwritten', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.home, 'bin'));
  writeFileSync(join(f.home, 'bin', 'rt-merge'), 'mine\n');
  const r = linkHome(f);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /bin\/rt-merge is a real file/);
  assert.equal(readFileSync(join(f.home, 'bin', 'rt-merge'), 'utf8'), 'mine\n');
  assert.equal(existsSync(join(f.home, 'rt-sched.py')), false);
});

test('a link whose repo file is edited away from origin/main is reported as drift', (t) => {
  const f = fixture(t);
  assert.equal(linkHome(f).status, 0);
  writeFileSync(join(f.repo, 'host', 'bin', 'rt-merge'), 'changed on the host\n');
  assert.deepEqual(drifted(f), ['bin/rt-merge']);
});

test('RT_LINK_REPLACE=1 moves a real copy to state/host-copies and links it; nothing else changes', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.home, 'bin'));
  writeFileSync(join(f.home, 'bin', 'rt-merge'), 'old copy\n');
  const r = spawnSync('bash', [join(f.repo, 'host', 'link-home.sh'), f.home], { encoding: 'utf8', env: { ...process.env, RT_LINK_REPLACE: '1' } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(lstatSync(join(f.home, 'bin', 'rt-merge')).isSymbolicLink());
  assert.equal(readFileSync(join(f.home, 'state', 'host-copies', 'bin_rt-merge'), 'utf8'), 'old copy\n');
  assert.deepEqual(drifted(f), []);
});

// Scheduler fixtures (#808): the repo's outbox bridge is a no-op stub, committed before the home is filled with stale copies
// of the old version. The stub keeps the stall cycle from reaching GitHub.
function schedFixture(t) {
  const f = fixture(t);
  writeFileSync(join(f.repo, 'host', 'outbox-bridge.mjs'), '// test stub: no outbox bridge\n');
  git(f.repo, ['add', '-A']);
  git(f.repo, [...GIT, 'commit', '-q', '--amend', '--no-edit']);
  git(f.repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  for (const rel of TOP) cpSync(join(f.repo, 'host', rel), join(f.home, rel));
  return f;
}

// A new host/ commit on origin/main; returns its short sha.
function mergeHostChange(f, body, rel = 'rt-work.sh') {
  writeFileSync(join(f.repo, 'host', rel), body);
  git(f.repo, ['add', '-A']);
  git(f.repo, [...GIT, 'commit', '-q', '-m', 'host fix']);
  git(f.repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  return spawnSync('git', ['-C', f.repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
}

// One non-dry scheduler cycle against the fixture home (fake gh, no network); the outbox bridge is the stub.
function schedOnce(f, extra = {}) {
  const fx = join(f.root, 'fx');
  mkdirSync(fx, { recursive: true });
  writeFileSync(join(fx, 'gh'), '#!/usr/bin/env bash\necho "[]"\n', { mode: 0o755 });
  writeFileSync(join(f.home, 'config.env'), 'RT_REPO=example/repo\nRT_OWNER=owner\nRT_WORKERS=1\nRT_MAX_LOAD=100000\nRT_MIN_MEM_MB=0\nRT_MAX_MEM_PSI=100000\n');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('RT_')));
  const r = spawnSync('python3', [join(host, 'rt-sched.py'), '--once'], {
    encoding: 'utf8', timeout: 120_000,
    env: { ...env, RT_HOME: f.home, RT_CODE_DIR: f.home, RT_REPO_DIR: f.repo, RT_GH_REAL: join(fx, 'gh'), ...extra },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
}

test('a host/ change merged to main reaches the loop home by link on the next cycle, and the commit is recorded', (t) => {
  const f = schedFixture(t);
  const sha = mergeHostChange(f, 'echo merged fix\n');
  git(f.repo, ['reset', '-q', '--hard', 'HEAD~1']);   // the checkout is behind origin/main, as after a merge
  schedOnce(f);
  for (const rel of TOP) {
    assert.ok(lstatSync(join(f.home, rel)).isSymbolicLink(), `${rel} is a link`);
    assert.equal(readlinkSync(join(f.home, rel)), realpathSync(join(f.repo, 'host', rel)), rel);
  }
  assert.equal(readFileSync(join(f.home, 'rt-work.sh'), 'utf8'), 'echo merged fix\n');
  assert.equal(readFileSync(join(f.home, 'state', 'host-commit'), 'utf8'), `${sha}\n`);
  assert.match(readFileSync(join(f.home, 'logs', 'sched.log'), 'utf8'), new RegExp(`linked from repo commit ${sha}$`, 'm'));
  assert.match(readFileSync(join(f.home, 'state', 'heartbeat'), 'utf8'), /^drift=$/m);
});

test('while a worker runs the refresh waits: copies stay, drift is reported, and the stall alert names the files', async (t) => {
  const f = schedFixture(t);
  mergeHostChange(f, 'echo merged fix\n');
  mkdirSync(join(f.home, 'locks'));
  const stale = readFileSync(join(f.home, 'rt-work.sh'), 'utf8');
  const lock = join(f.home, 'locks', '808.lock');
  const holder = spawn('python3', ['-c', 'import fcntl,sys,time\nf=open(sys.argv[1],"a")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("ready",flush=True)\ntime.sleep(60)', lock]);
  try {
    await new Promise((ok) => holder.stdout.once('data', ok));
    const alerts = join(f.root, 'stall.txt');
    schedOnce(f, { RT_STALL_ALERT_CMD: `printf '%s|%s\\n' "$RT_STALL_KIND" "$RT_DRIFT_FILES" >> ${alerts}` });
    assert.equal(readFileSync(join(f.home, 'rt-work.sh'), 'utf8'), stale);
    assert.equal(lstatSync(join(f.home, 'rt-work.sh')).isSymbolicLink(), false);
    assert.equal(existsSync(join(f.home, 'state', 'host-commit')), false);
    const out = readFileSync(alerts, 'utf8');
    assert.match(out, /^host-drift\|.*\brt-work\.sh\b/);
    assert.ok(!out.includes(f.root));
  } finally {
    holder.kill();
  }
});

test('the worker start line records host=<commit> from the last refresh, or none before one', (t) => {
  const f = fixture(t);
  const line = readFileSync(join(host, 'rt-work.sh'), 'utf8').match(/^log "worker start .*$/m)[0];
  mkdirSync(join(f.home, 'state'), { recursive: true });
  mkdirSync(join(f.home, 'logs'));
  mkdirSync(join(f.root, 'code', 'bin'), { recursive: true });
  writeFileSync(join(f.root, 'code', 'bin', 'rt-window'), '#!/usr/bin/env bash\necho w\n', { mode: 0o755 });
  const start = () => {
    const r = spawnSync('bash', ['-c', `log(){ echo "$*" >>"$RT_HOME/logs/workers.log"; }; n=808; HARNESS_EFF=pi; CHIEF_MODEL=m; GATE_ONLY=0; BASE=main\n${line}`],
      { encoding: 'utf8', env: { ...process.env, RT_HOME: f.home, RT_CODE_DIR: join(f.root, 'code') } });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(join(f.home, 'logs', 'workers.log'), 'utf8').trim().split('\n').at(-1);
  };
  assert.match(start(), / host=none /);
  writeFileSync(join(f.home, 'state', 'host-commit'), 'abc1234\n');
  assert.match(start(), / host=abc1234 /);
});

test('a refresh that changes rt-sched.py re-execs the scheduler on the new code, once', (t) => {
  const f = schedFixture(t);
  mergeHostChange(f, readFileSync(join(host, 'rt-sched.py'), 'utf8') + '# test: changed on main\n', 'rt-sched.py');
  schedOnce(f);
  assert.equal(readlinkSync(join(f.home, 'rt-sched.py')), realpathSync(join(f.repo, 'host', 'rt-sched.py')));
  const log = readFileSync(join(f.home, 'logs', 'sched.log'), 'utf8');
  assert.equal(log.match(/scheduler code changed; re-exec/g).length, 1);
  assert.match(readFileSync(join(f.home, 'state', 'heartbeat'), 'utf8'), /^drift=$/m);
});

test('a refresh does not fast-forward a checkout that is not on main, but still links', (t) => {
  const f = schedFixture(t);
  mergeHostChange(f, 'echo merged fix\n');
  git(f.repo, ['reset', '-q', '--hard', 'HEAD~1']);
  git(f.repo, ['checkout', '-q', '-b', 'side']);
  const before = spawnSync('git', ['-C', f.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout;
  schedOnce(f);
  assert.equal(spawnSync('git', ['-C', f.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout, before);
  assert.ok(lstatSync(join(f.home, 'rt-work.sh')).isSymbolicLink());
});

test('a refresh whose new rt-sched.py does not compile keeps the running scheduler', (t) => {
  const f = schedFixture(t);
  mergeHostChange(f, readFileSync(join(host, 'rt-sched.py'), 'utf8') + 'def broken(:\n', 'rt-sched.py');
  schedOnce(f);
  const log = readFileSync(join(f.home, 'logs', 'sched.log'), 'utf8');
  assert.match(log, /new rt-sched\.py does not compile/);
  assert.doesNotMatch(log, /re-exec/);
});

test('rt-delegate finds the checkout scripts/ through a linked home, not the home parent', (t) => {
  const f = fixture(t);
  const lines = readFileSync(join(host, 'bin', 'rt-delegate'), 'utf8').split('\n').filter((l) => /^self=|^loader=/.test(l));
  assert.equal(lines.length, 2);
  writeFileSync(join(f.repo, 'host', 'bin', 'probe'), `#!/usr/bin/env bash\n${lines.join('\n')}\necho "$loader"\n`, { mode: 0o755 });
  mkdirSync(join(f.home, 'bin'));
  symlinkSync(join(f.repo, 'host', 'bin', 'probe'), join(f.home, 'bin', 'probe'));
  const r = spawnSync('bash', [join(f.home, 'bin', 'probe')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const got = r.stdout.trim();
  assert.equal(basename(got), 'role-practices.mjs');
  assert.equal(realpathSync(dirname(dirname(got))), realpathSync(f.repo));
});

test('mem_available_mb reads vm_stat only for the default /proc/meminfo, so a missing test path stays None on macOS', () => {
  const py = 'import importlib.util, sys\ns = importlib.util.spec_from_file_location("rts", sys.argv[1])\nm = importlib.util.module_from_spec(s)\ns.loader.exec_module(m)\nsys.platform = "darwin"\nprint(m.mem_available_mb("/nonexistent/meminfo"))';
  const fx = mkdtempSync(join(tmpdir(), 'rt-vmstat-'));
  writeFileSync(join(fx, 'vm_stat'), '#!/bin/sh\necho "Mach Virtual Memory Statistics: (page size of 4096 bytes)"\necho "Pages free: 1000."\n', { mode: 0o755 });
  const r = spawnSync('python3', ['-c', py, join(host, 'rt-sched.py')], { encoding: 'utf8', env: { ...process.env, RT_HOME: fx, PATH: `${fx}:${process.env.PATH}` } });
  rmSync(fx, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'None');
});
