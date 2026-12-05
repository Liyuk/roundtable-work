// rt-work.sh sync_main: after a fetch, local main fast-forwards to origin/main; diverged main is never touched. Local bare origin, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'rt-work.sh'), 'utf8');
const syncMain = script.match(/^sync_main\(\)\{[\s\S]*?^\}$/m)[0];
// Runs the real helper the way the script calls it: a fetch, then sync_main, with a stub log that prints.
const harness = `set -uo pipefail\nn=767\nlog(){ echo "LOG $*"; }\n${syncMain}\n`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-main-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (repo, name) => { writeFileSync(join(repo, name), name); git(repo, 'add', name); git(repo, 'commit', '-q', '-m', name); };
  const seed = join(dir, 'seed'), origin = join(dir, 'origin.git'), clone = join(dir, 'clone');
  git(dir, 'init', '-q', '-b', 'main', seed);
  commit(seed, 'base');
  git(dir, 'clone', '-q', '--bare', seed, origin);
  git(dir, 'clone', '-q', origin, clone);
  const pushUpstream = (name) => { commit(seed, name); git(seed, 'push', '-q', origin, 'main'); };
  const syncFrom = (repo) => {
    git(repo, 'fetch', '-q', 'origin');
    return spawnSync('bash', ['-c', harness + 'REPO_DIR="$1"; sync_main', 'x', repo], { encoding: 'utf8', env }).stdout;
  };
  return { clone, git, commit, pushUpstream, syncFrom };
}

test('fast-forwards checked-out local main to a new origin/main', (t) => {
  const f = fixture(t);
  f.pushUpstream('two');
  f.syncFrom(f.clone);
  assert.equal(f.git(f.clone, 'rev-parse', 'main'), f.git(f.clone, 'rev-parse', 'origin/main'));
});

test('fast-forwards a non-checked-out local main to a new origin/main', (t) => {
  const f = fixture(t);
  f.git(f.clone, 'checkout', '-q', '-b', 'other');
  f.pushUpstream('two');
  f.syncFrom(f.clone);
  assert.equal(f.git(f.clone, 'rev-parse', 'main'), f.git(f.clone, 'rev-parse', 'origin/main'));
});

test('diverged local main is left alone, with a WARN and no force', (t) => {
  const f = fixture(t);
  f.commit(f.clone, 'local-only');
  const before = f.git(f.clone, 'rev-parse', 'main');
  f.pushUpstream('upstream');
  const out = f.syncFrom(f.clone);
  assert.equal(f.git(f.clone, 'rev-parse', 'main'), before);
  assert.notEqual(before, f.git(f.clone, 'rev-parse', 'origin/main'));
  assert.match(out, /^LOG WARN local main not fast-forwarded/m);
});
