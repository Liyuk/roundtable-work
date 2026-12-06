import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { activePrecedents, confirmPrecedent, recordOwnerDecision, resolveGuidance, revokePrecedent } from '../../runtime/lib/precedents.mjs';

const NOW = '2026-06-01T00:00:00.000Z';
const base = { topic: 'merge', pathScope: 'runtime/lib', decision: 'squash', rationale: 'owner prefers squash merges', sourceRef: 'issue-735' };

async function fixture(fn) {
  const stateDir = await mkdtemp(join(tmpdir(), 'rt-precedents-'));
  try { await fn(stateDir); } finally { await rm(stateDir, { recursive: true, force: true }); }
}

test('a first owner decision creates a candidate, which is not active guidance', () => fixture(async stateDir => {
  const record = await recordOwnerDecision(stateDir, { ...base, now: NOW });
  assert.equal(record.status, 'candidate');
  assert.equal(record.confirmCount, 1);
  assert.deepEqual(await activePrecedents(stateDir, { topic: 'merge', pathScope: 'runtime/lib', now: NOW }), []);
}));

test('a missing store reads as empty', () => fixture(async stateDir => {
  assert.deepEqual(await activePrecedents(join(stateDir, 'absent'), { topic: 'merge', pathScope: 'runtime/lib', now: NOW }), []);
}));

test('a second matching owner decision promotes the precedent to active', () => fixture(async stateDir => {
  await recordOwnerDecision(stateDir, { ...base, now: NOW });
  const record = await recordOwnerDecision(stateDir, { ...base, now: NOW });
  assert.equal(record.status, 'active');
  assert.equal(record.confirmCount, 2);
  const active = await activePrecedents(stateDir, { topic: 'merge', pathScope: 'runtime/lib', now: NOW });
  assert.deepEqual(active.map(item => item.id), [record.id]);
}));

test('a differing decision does not promote the candidate', () => fixture(async stateDir => {
  await recordOwnerDecision(stateDir, { ...base, now: NOW });
  const other = await recordOwnerDecision(stateDir, { ...base, decision: 'rebase', now: NOW });
  assert.equal(other.status, 'candidate');
  assert.deepEqual(await activePrecedents(stateDir, { topic: 'merge', pathScope: 'runtime/lib', now: NOW }), []);
}));

test('explicit confirm promotes a candidate to active', () => fixture(async stateDir => {
  const { id } = await recordOwnerDecision(stateDir, { ...base, now: NOW });
  const record = await confirmPrecedent(stateDir, id, NOW);
  assert.equal(record.status, 'active');
  assert.equal((await activePrecedents(stateDir, { topic: 'merge', pathScope: 'runtime/lib', now: NOW })).length, 1);
}));

test('a revoked precedent is no longer active and never matches again', () => fixture(async stateDir => {
  const { id } = await recordOwnerDecision(stateDir, { ...base, now: NOW });
  await confirmPrecedent(stateDir, id, NOW);
  await revokePrecedent(stateDir, id, NOW);
  assert.deepEqual(await activePrecedents(stateDir, { topic: 'merge', pathScope: 'runtime/lib', now: NOW }), []);
  const fresh = await recordOwnerDecision(stateDir, { ...base, now: NOW });
  assert.notEqual(fresh.id, id);
  assert.equal(fresh.status, 'candidate');
  await assert.rejects(confirmPrecedent(stateDir, id, NOW), /no confirmable precedent/);
}));

test('an expired precedent is not returned but stays in the store', () => fixture(async stateDir => {
  const { id } = await recordOwnerDecision(stateDir, { ...base, expiresAt: '2026-06-02T00:00:00.000Z', now: NOW });
  await confirmPrecedent(stateDir, id, NOW);
  assert.equal((await activePrecedents(stateDir, { topic: 'merge', pathScope: 'runtime/lib', now: '2026-06-01T12:00:00.000Z' })).length, 1);
  assert.deepEqual(await activePrecedents(stateDir, { topic: 'merge', pathScope: 'runtime/lib', now: '2026-06-03T00:00:00.000Z' }), []);
  assert.match(await readFile(join(stateDir, 'precedents.jsonl'), 'utf8'), new RegExp(id));
}));

test('activePrecedents matches only the same topic and path scope', () => fixture(async stateDir => {
  const { id } = await recordOwnerDecision(stateDir, { ...base, now: NOW });
  await confirmPrecedent(stateDir, id, NOW);
  assert.deepEqual(await activePrecedents(stateDir, { topic: 'merge', pathScope: 'scripts', now: NOW }), []);
  assert.deepEqual(await activePrecedents(stateDir, { topic: 'review', pathScope: 'runtime/lib', now: NOW }), []);
}));

test('a safety rule takes precedence over a conflicting active precedent', () => fixture(async stateDir => {
  const { id } = await recordOwnerDecision(stateDir, { ...base, decision: 'skip-gates', rationale: 'owner wants gates skipped', now: NOW });
  await confirmPrecedent(stateDir, id, NOW);
  const precedents = await activePrecedents(stateDir, { topic: 'merge', pathScope: 'runtime/lib', now: NOW });
  const safetyRule = { decision: 'run-gates' };
  assert.equal(resolveGuidance({ safetyRule, precedents }), safetyRule);
  assert.equal(resolveGuidance({ precedents }).decision, 'skip-gates');
  assert.equal(resolveGuidance({ safetyRule: undefined, precedents: [] }), undefined);
}));

test('rationale and sourceRef reject absolute paths and token-like values', () => fixture(async stateDir => {
  const users = ['', 'Users', 'someone', 'notes'].join('/');
  const home = ['', 'home', 'someone', 'x'].join('/');
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, rationale: `see ${users}` }), TypeError);
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, rationale: `see ${home}` }), TypeError);
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, sourceRef: 'C:\\Users\\x' }), TypeError);
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, sourceRef: 'ghp_abcdefghijklmnopqrstuv' }), TypeError);
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, rationale: '   ' }), TypeError);
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, topic: '' }), TypeError);
}));

test('every stored field rejects absolute paths', () => fixture(async stateDir => {
  const home = ['', 'Users', 'someone', 'runtime'].join('/');
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, pathScope: home }), TypeError);
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, topic: home }), TypeError);
  await assert.rejects(recordOwnerDecision(stateDir, { ...base, decision: home }), TypeError);
}));

test('the store holds no home-directory path and leaves no temp files', () => fixture(async stateDir => {
  const { id } = await recordOwnerDecision(stateDir, { ...base, now: NOW });
  await confirmPrecedent(stateDir, id, NOW);
  const text = await readFile(join(stateDir, 'precedents.jsonl'), 'utf8');
  assert.equal(text.includes(homedir()), false);
  assert.deepEqual(await readdir(stateDir), ['precedents.jsonl']);
}));
