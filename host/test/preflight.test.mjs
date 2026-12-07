// rt-preflight checks PATH only; every case runs with a fake PATH so results do not depend on the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const PREFLIGHT = join(hostDir, 'bin', 'rt-preflight');
const START_BOX = join(hostDir, 'start-box.sh');
const TOOLS = ['flock', 'timeout', 'date', 'sha1sum', 'python3', 'node', 'gh', 'git', 'tmux'];

function stubBin(t, dir, tools) {
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tool of tools) {
    writeFileSync(join(dir, tool), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, tool), 0o755);
  }
  return dir;
}

function runPreflight(path) {
  return spawnSync('/bin/bash', [PREFLIGHT], { env: { PATH: path }, encoding: 'utf8' });
}

test('missing flock fails with a FAIL flock line and exit 1', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = stubBin(t, join(root, 'bin'), TOOLS.filter((tool) => tool !== 'flock'));
  const r = runPreflight(bin);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^FAIL flock: .+$/m);
  assert.match(r.stdout, /^PASS timeout$/m);
});

test('all tools present pass in order and exit 0', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = stubBin(t, join(root, 'bin'), TOOLS);
  const r = runPreflight(bin);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n'), TOOLS.map((tool) => `PASS ${tool}`));
});

test('start-box refuses to start and never calls tmux when preflight fails', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-session-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const instance = join(root, 'rt-loop');
  mkdirSync(join(instance, 'bin'), { recursive: true });
  copyFileSync(START_BOX, join(instance, 'start-box.sh'));
  writeFileSync(join(instance, 'bin', 'rt-agent'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(instance, 'bin', 'rt-preflight'), '#!/bin/sh\necho "FAIL flock: brew install flock"\nexit 1\n');
  chmodSync(join(instance, 'bin', 'rt-agent'), 0o755);
  chmodSync(join(instance, 'bin', 'rt-preflight'), 0o755);
  const fakeBin = join(root, 'fakebin');
  mkdirSync(fakeBin);
  const log = join(root, 'tmux.log');
  writeFileSync(join(fakeBin, 'tmux'), `#!/bin/sh\necho "$*" >> "${log}"\nexit 0\n`);
  chmodSync(join(fakeBin, 'tmux'), 0o755);
  const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
  delete env.RT_SESSION;
  delete env.RT_HOME;
  delete env.RT_CODE_DIR;
  const r = spawnSync('/bin/bash', [join(instance, 'start-box.sh')], { env, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(log), false, existsSync(log) ? readFileSync(log, 'utf8') : '');
});
