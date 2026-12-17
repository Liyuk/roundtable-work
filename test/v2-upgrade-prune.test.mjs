import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { activateInstalledPin, CURRENT_LINK, pruneOldReleases } from '../runtime/upgrade.ts';

function sha(ch) {
  return ch.repeat(40);
}

function makeReleaseDir(releasesRoot, name, mtimeSec) {
  const dir = join(releasesRoot, name);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'solosteward.ts'), `// ${name}\n`);
  const t = new Date(mtimeSec * 1000);
  utimesSync(dir, t, t);
  return dir;
}

test('pruneOldReleases preserves current, active, previous, and newest keepRecent SHA dirs', async (t) => {
  const releasesRoot = mkdtempSync(join(tmpdir(), 'rt-prune-'));
  t.after(() => rmSync(releasesRoot, { recursive: true, force: true }));

  const currentSha = sha('1');
  const activeSha = sha('2');
  const previousSha = sha('3');
  const oldA = sha('a');
  const oldB = sha('b');
  const recentC = sha('c');
  const recentD = sha('d');

  // Give protected pins the oldest mtimes to verify they are never pruned by age.
  makeReleaseDir(releasesRoot, currentSha, 100);
  makeReleaseDir(releasesRoot, activeSha, 110);
  makeReleaseDir(releasesRoot, previousSha, 120);

  makeReleaseDir(releasesRoot, oldA, 200);
  makeReleaseDir(releasesRoot, oldB, 300);
  makeReleaseDir(releasesRoot, recentC, 400);
  makeReleaseDir(releasesRoot, recentD, 500);

  symlinkSync(currentSha, join(releasesRoot, CURRENT_LINK));
  writeFileSync(join(releasesRoot, 'active'), `${activeSha}\n`);
  writeFileSync(join(releasesRoot, 'previous'), `${previousSha}\n`);

  const removed = await pruneOldReleases(releasesRoot, { keepRecent: 2 });
  assert.deepEqual(removed.sort(), [oldA, oldB].sort());

  assert.equal(existsSync(join(releasesRoot, currentSha)), true);
  assert.equal(existsSync(join(releasesRoot, activeSha)), true);
  assert.equal(existsSync(join(releasesRoot, previousSha)), true);
  assert.equal(existsSync(join(releasesRoot, recentC)), true);
  assert.equal(existsSync(join(releasesRoot, recentD)), true);
  assert.equal(existsSync(join(releasesRoot, oldA)), false);
  assert.equal(existsSync(join(releasesRoot, oldB)), false);

  assert.equal(readlinkSync(join(releasesRoot, CURRENT_LINK)), currentSha);
  assert.equal(readFileSync(join(releasesRoot, 'active'), 'utf8').trim(), activeSha);
  assert.equal(readFileSync(join(releasesRoot, 'previous'), 'utf8').trim(), previousSha);
});

test('pruneOldReleases never deletes non-SHA directories, files, or symlinks', async (t) => {
  const releasesRoot = mkdtempSync(join(tmpdir(), 'rt-prune-nonsha-'));
  t.after(() => rmSync(releasesRoot, { recursive: true, force: true }));

  const oldSha = sha('e');
  const shaFile = sha('f');
  const shaSymlink = sha('0');

  makeReleaseDir(releasesRoot, oldSha, 100);
  makeReleaseDir(releasesRoot, 'cache', 50);
  makeReleaseDir(releasesRoot, 'abc123', 50);
  writeFileSync(join(releasesRoot, 'notes.txt'), 'keep\n');
  writeFileSync(join(releasesRoot, shaFile), 'not a directory\n');
  symlinkSync('cache', join(releasesRoot, shaSymlink));

  const removed = await pruneOldReleases(releasesRoot, { keepRecent: 0 });
  assert.deepEqual(removed, [oldSha]);

  assert.equal(existsSync(join(releasesRoot, oldSha)), false);
  assert.equal(existsSync(join(releasesRoot, 'cache')), true);
  assert.equal(existsSync(join(releasesRoot, 'abc123')), true);
  assert.equal(existsSync(join(releasesRoot, 'notes.txt')), true);
  assert.equal(existsSync(join(releasesRoot, shaFile)), true);
  assert.equal(existsSync(join(releasesRoot, shaSymlink)), true);
});

test('pruneOldReleases returns empty array when releasesRoot does not exist', async () => {
  const missing = join(tmpdir(), `rt-prune-missing-${Date.now()}-${Math.random()}`);
  const removed = await pruneOldReleases(missing);
  assert.deepEqual(removed, []);
});

test('activateInstalledPin prunes older releases beyond default keepRecent=5', async (t) => {
  const releasesRoot = mkdtempSync(join(tmpdir(), 'rt-prune-activate-'));
  t.after(() => rmSync(releasesRoot, { recursive: true, force: true }));

  const priorActive = sha('1');
  const newActive = sha('9');
  const older = [sha('a'), sha('b')];
  const recentFive = [sha('c'), sha('d'), sha('e'), sha('f'), sha('0')];

  makeReleaseDir(releasesRoot, priorActive, 100);
  writeFileSync(join(releasesRoot, 'active'), `${priorActive}\n`);
  symlinkSync(priorActive, join(releasesRoot, CURRENT_LINK));

  older.forEach((s, i) => makeReleaseDir(releasesRoot, s, 200 + i));
  recentFive.forEach((s, i) => makeReleaseDir(releasesRoot, s, 300 + i));
  makeReleaseDir(releasesRoot, newActive, 400);

  await activateInstalledPin(releasesRoot, newActive);

  assert.equal(existsSync(join(releasesRoot, newActive)), true);
  assert.equal(existsSync(join(releasesRoot, priorActive)), true);
  for (const s of recentFive) {
    assert.equal(existsSync(join(releasesRoot, s)), true);
  }
  for (const s of older) {
    assert.equal(existsSync(join(releasesRoot, s)), false);
  }
});
