import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const FILE = 'precedents.jsonl';
const UNSAFE = /\/Users\/|\/home\/|\/root\/|C:\\|\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|AKIA)[A-Za-z0-9_]{12,}|\beyJ[\w-]{10,}\.[\w-]{10,}\./;
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;

async function load(stateDir) {
  let text;
  try { text = await readFile(join(stateDir, FILE), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function save(stateDir, records) {
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, FILE);
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, records.map(record => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600 });
  await rename(tmp, file);
}

const sameKey = (record, { topic, pathScope, decision }) => record.topic === topic && record.pathScope === pathScope && record.decision === decision;

/** A new owner decision is a candidate; a second matching decision (not revoked) promotes it to active. */
export async function recordOwnerDecision(stateDir, { topic, pathScope, decision, rationale, sourceRef, expiresAt, now = new Date().toISOString() }) {
  for (const [name, value] of Object.entries({ topic, pathScope, decision, rationale })) {
    if (!nonEmpty(value)) throw new TypeError(`${name} must be a non-empty string`);
  }
  for (const [name, value] of Object.entries({ topic, pathScope, decision, rationale, sourceRef })) {
    if (value !== undefined && UNSAFE.test(value)) throw new TypeError(`${name} must not contain absolute paths or tokens`);
  }
  const records = await load(stateDir);
  let record = records.find(item => item.status !== 'revoked' && sameKey(item, { topic, pathScope, decision }));
  if (record) {
    record.confirmCount += 1;
    if (record.confirmCount >= 2) record.status = 'active';
    record.updatedAt = now;
  } else {
    record = { id: randomUUID(), topic, pathScope, decision, rationale, status: 'candidate', confirmCount: 1, sourceRef, updatedAt: now };
    if (expiresAt) record.expiresAt = expiresAt;
    records.push(record);
  }
  await save(stateDir, records);
  return record;
}

export async function confirmPrecedent(stateDir, id, now = new Date().toISOString()) {
  const records = await load(stateDir);
  const record = records.find(item => item.id === id && item.status !== 'revoked');
  if (!record) throw new Error(`no confirmable precedent ${id}`);
  Object.assign(record, { status: 'active', updatedAt: now });
  await save(stateDir, records);
  return record;
}

export async function revokePrecedent(stateDir, id, now = new Date().toISOString()) {
  const records = await load(stateDir);
  const record = records.find(item => item.id === id);
  if (!record) throw new Error(`no precedent ${id}`);
  Object.assign(record, { status: 'revoked', updatedAt: now });
  await save(stateDir, records);
  return record;
}

/** Active, unexpired precedents for a topic and path scope. Expired records stay in the file but are not returned. */
export async function activePrecedents(stateDir, { topic, pathScope, now = new Date().toISOString() }) {
  const at = Date.parse(now);
  return (await load(stateDir)).filter(record => record.status === 'active' && record.topic === topic && record.pathScope === pathScope
    && (!record.expiresAt || Date.parse(record.expiresAt) >= at));
}

/** Safety configuration always wins; an advisory precedent applies only when no safety rule is defined. */
export function resolveGuidance({ safetyRule, precedents = [] }) {
  return safetyRule !== undefined ? safetyRule : precedents[0];
}
