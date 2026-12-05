import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectStatus } from '../runtime/lib/status.mjs';
import { openInterventions } from '../runtime/lib/interventions.mjs';

const NOW = Date.UTC(2026, 10, 15);
const sources = { github: async () => ({ issues: [], queue: [] }), local: async () => ({ issues: [] }) };
const intervention = (reason) => ({ category: 'merge', ref: '#1', reason, internalized: 'no', source: 'owner', at: new Date(NOW - 3_600_000).toISOString() });

test('external anchor: status reads the freeze ledger and interventions from <anchor>/state', async (t) => {
  const anchor = await mkdtemp(join(tmpdir(), 'rt-status-anchor-'));
  t.after(() => rm(anchor, { recursive: true, force: true }));
  const stateDir = join(anchor, 'state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'freeze-ledger.jsonl'), '');
  openInterventions(anchor, { stateDir }).append(intervention('external'), { key: 'k1' });

  const snapshot = await collectStatus({ workRoot: anchor, sources, now: () => NOW });
  assert.equal(snapshot.selfSupervision.interventions, 1);
  assert.equal(snapshot.selfSupervision.na, undefined);
});

test('legacy .roundtable work root: status keeps reading <workspace>/.roundtable/state', async (t) => {
  const repo = await mkdtemp(join(tmpdir(), 'rt-status-legacy-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const legacy = join(repo, '.roundtable');
  await mkdir(join(legacy, 'state'), { recursive: true });
  await writeFile(join(legacy, 'state', 'freeze-ledger.jsonl'), '');
  openInterventions(repo).append(intervention('legacy'), { key: 'k1' });

  const snapshot = await collectStatus({ workRoot: legacy, sources, now: () => NOW });
  assert.equal(snapshot.selfSupervision.interventions, 1);
});
