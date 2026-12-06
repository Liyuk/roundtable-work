import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moduleFingerprint, recordGreen, recordRed, verifyProperty } from '../lib/mutation-proof.mjs';

const setup = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-mutation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const module = join(dir, 'module.mjs');
  writeFileSync(module, 'export const v = 1;\n');
  return { ledger: join(dir, 'ledger.json'), module };
};

test('accepts a property whose red run precedes its green run at the current fingerprint', (t) => {
  const { ledger, module } = setup(t);
  const fp = moduleFingerprint(module);
  recordRed(ledger, 'no-merge-without-ci', fp);
  recordGreen(ledger, 'no-merge-without-ci', fp);
  assert.deepEqual(verifyProperty(ledger, 'no-merge-without-ci', fp), { ok: true });
});

test('rejects a never-failed property: green without a prior red', (t) => {
  const { ledger, module } = setup(t);
  const fp = moduleFingerprint(module);
  recordGreen(ledger, 'no-merge-without-ci', fp);
  assert.deepEqual(verifyProperty(ledger, 'no-merge-without-ci', fp), { ok: false, reason: 'never failed' });
});

test('rejects a stale property whose module changed after the proof was recorded', (t) => {
  const { ledger, module } = setup(t);
  const before = moduleFingerprint(module);
  recordRed(ledger, 'no-merge-without-ci', before);
  recordGreen(ledger, 'no-merge-without-ci', before);
  writeFileSync(module, 'export const v = 2;\n');
  assert.deepEqual(verifyProperty(ledger, 'no-merge-without-ci', moduleFingerprint(module)), { ok: false, reason: 'stale' });
});
