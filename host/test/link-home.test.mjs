// host/link-home.sh (#768): a fresh loop home whose deployed files are links into the repo reports no drift.
// Local fixtures only: the repo is a temp git repo with refs/remotes/origin/main and no remote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
