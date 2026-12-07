import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANIFEST, PIN_FILE, loadManifest, treeChecksum } from '../scripts/skill-deps.mjs';
import { parallelAcceptanceEnabled, resolvePractices } from '../scripts/role-practices.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'scripts', 'role-practices.mjs');
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const PIN = 'a'.repeat(40);
const manifest = await loadManifest(MANIFEST);

const emptyWorktree = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-practices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const clone = () => structuredClone(manifest);

// Installs a skill copy under the worktree and pins the manifest entry to its real tree checksum (verified).
async function verifiedUpstream(man, worktree, id, dir = join('.agents', 'skills')) {
  const skill = join(worktree, dir, id);
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), `---\nname: ${id}\n---\n`);
  writeFileSync(join(skill, PIN_FILE), `${PIN}\n`);
  const entry = man.skills.find((s) => s.id === id);
  entry.pin = PIN;
  entry.checksum = await treeChecksum(skill);
}

const ids = (lines) => lines.map((l) => l.id);
const SHOW = 'show-me-your-work';
const EXPECTED = {
  chief: ['architect', 'correct', SHOW],
  developer: ['tdd', 'implement', 'sequence-verifiable-units', 'prove-it-works', SHOW],
  fixer: ['diagnosing-bugs', SHOW],
  reviewer: ['blast-radius', 'code-review', SHOW],
  researcher: [SHOW],
  verifier: ['prove-it-works', SHOW],
  security: [SHOW],
};

test('each of the seven roles loads its required practices in order, from the in-repo fallback when no upstream is verified', async (t) => {
  for (const [role, expected] of Object.entries(EXPECTED)) {
    const lines = await resolvePractices(role, { manifest: clone(), worktree: emptyWorktree(t) });
    assert.deepEqual(ids(lines), expected, role);
    for (const line of lines) {
      assert.equal(line.requirement, 'required', `${role}/${line.id}`);
      assert.equal(line.kind, 'fallback', `${role}/${line.id}`);
      assert.equal(line.where, join(root, 'practice', 'fallback', `${line.id}.md`), `${role}/${line.id}`);
      assert.ok(existsSync(line.where), line.where);
    }
  }
});

test('a verified pinned upstream skill is used in place of the fallback', async (t) => {
  const man = clone();
  const worktree = emptyWorktree(t);
  await verifiedUpstream(man, worktree, 'tdd', join('.claude', 'skills'));
  const [tdd, implement] = await resolvePractices('developer', { manifest: man, worktree });
  assert.deepEqual([tdd.kind, implement.kind], ['upstream', 'fallback']);
  assert.equal(tdd.where, join(worktree, '.claude', 'skills', 'tdd', 'SKILL.md'));
});

test('a required skill present without a verified pin falls back', async (t) => {
  const worktree = emptyWorktree(t);
  mkdirSync(join(worktree, '.agents', 'skills', 'tdd'), { recursive: true });
  writeFileSync(join(worktree, '.agents', 'skills', 'tdd', 'SKILL.md'), 'unpinned copy\n');
  const [tdd] = await resolvePractices('developer', { manifest: clone(), worktree });
  assert.equal(tdd.kind, 'fallback');
  assert.equal(tdd.where, join(root, 'practice', 'fallback', 'tdd.md'));
});

test('an optional skill is attached only when present and verified; absence is silent', async (t) => {
  const absent = await resolvePractices('researcher', { manifest: clone(), worktree: emptyWorktree(t) });
  assert.deepEqual(ids(absent), [SHOW]);

  const unverified = emptyWorktree(t);
  mkdirSync(join(unverified, '.agents', 'skills', 'figure-it-out'), { recursive: true });
  writeFileSync(join(unverified, '.agents', 'skills', 'figure-it-out', 'SKILL.md'), 'x\n');
  assert.deepEqual(ids(await resolvePractices('researcher', { manifest: clone(), worktree: unverified })), [SHOW]);

  const man = clone();
  const present = emptyWorktree(t);
  await verifiedUpstream(man, present, 'figure-it-out');
  const lines = await resolvePractices('researcher', { manifest: man, worktree: present });
  assert.deepEqual(lines.map((l) => [l.id, l.requirement, l.kind]), [
    ['figure-it-out', 'optional', 'upstream'],
    [SHOW, 'required', 'fallback'],
  ]);
});

test('rt-delegate no longer references the host-local skills directory and uses the loader', () => {
  const text = read('host/bin/rt-delegate');
  assert.doesNotMatch(text, /pi\/agent/);
  assert.doesNotMatch(text, /\$HOME\/\.pi/);
  assert.match(text, /role-practices\.mjs/);
});

test('rt-delegate locates the loader from its own script directory, not from the target workspace or RT_HOME', () => {
  const loaderLine = read('host/bin/rt-delegate').split('\n').find((l) => l.startsWith('loader='));
  assert.match(loaderLine, /^loader="\$\(cd "\$\(dirname "\$self"\)\/\.\.\/\.\." && pwd\)\/scripts\/role-practices\.mjs"/);   // $self is BASH_SOURCE[0], resolved once through a link (#808)
  assert.match(read('host/bin/rt-delegate'), /^self="\$\{BASH_SOURCE\[0\]\}"; if \[ -L "\$self" \]; then self="\$\(readlink "\$self"\)"; fi/m);
  assert.doesNotMatch(loaderLine, /\$wd\/scripts|\$RT_HOME\/\.\./);
  assert.ok(existsSync(join(root, 'host', 'bin', '..', '..', 'scripts', 'role-practices.mjs')));
});

test('parallel acceptance stays off unless RT_PARALLEL_ACCEPTANCE=1', () => {
  assert.equal(parallelAcceptanceEnabled({}), false);
  assert.equal(parallelAcceptanceEnabled({ RT_PARALLEL_ACCEPTANCE: '0' }), false);
  assert.equal(parallelAcceptanceEnabled({ RT_PARALLEL_ACCEPTANCE: 'yes' }), false);
  assert.equal(parallelAcceptanceEnabled({ RT_PARALLEL_ACCEPTANCE: '1' }), true);
});

test('a Cursor-only step that cannot be loaded records one skip line and processing continues', async (t) => {
  const lines = await resolvePractices('developer', {
    manifest: clone(),
    worktree: emptyWorktree(t),
    steps: [{ id: 'cursor-only-step', cursorOnly: true }, 'implement'],
  });
  assert.equal(lines.filter((l) => l.kind === 'skipped').length, 1);
  assert.equal(lines[0].id, 'cursor-only-step');
  assert.equal(lines[0].kind, 'skipped');
  assert.equal(lines[1].id, 'implement');
  assert.equal(lines[1].kind, 'fallback');
});

test('CLI prints one tab-separated line per practice and exits 2 for an unknown role', (t) => {
  const worktree = emptyWorktree(t);
  const run = spawnSync(process.execPath, [cli, 'reviewer', worktree], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const rows = run.stdout.trimEnd().split('\n').map((l) => l.split('\t'));
  assert.deepEqual(rows.map((r) => r.slice(0, 3)), [
    ['blast-radius', 'required', 'fallback'],
    ['code-review', 'required', 'fallback'],
    [SHOW, 'required', 'fallback'],
  ]);
  assert.equal(spawnSync(process.execPath, [cli, 'nobody', worktree], { encoding: 'utf8' }).status, 2);
});

test('new files contain no hostnames, IP addresses, usernames, or home-directory paths', () => {
  const files = ['scripts/role-practices.mjs', 'docs/role-practices.md'];
  const patterns = [/\/home\//, /\/Users\//, /\bC:\\/, /\b\d{1,3}(?:\.\d{1,3}){3}\b/, /\b[\w-]+\.(?:internal|local|lan|corp)\b/, /\$HOME\b/];
  for (const file of files) {
    const text = read(file);
    for (const re of patterns) assert.doesNotMatch(text, re, `${file}: ${re}`);
  }
});
