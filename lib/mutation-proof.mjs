import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const readLedger = (ledger) => (existsSync(ledger) ? JSON.parse(readFileSync(ledger, 'utf8')) : []);

const append = (ledger, property, verdict, fingerprint) => {
  writeFileSync(ledger, `${JSON.stringify([...readLedger(ledger), { property, verdict, fingerprint }], null, 2)}\n`);
};

export const moduleFingerprint = (modulePath) => createHash('sha256').update(readFileSync(modulePath)).digest('hex');
export const recordRed = (ledger, property, fingerprint) => append(ledger, property, 'fail', fingerprint);
export const recordGreen = (ledger, property, fingerprint) => append(ledger, property, 'pass', fingerprint);

export function verifyProperty(ledger, property, fingerprint) {
  const runs = readLedger(ledger).filter((run) => run.property === property);
  if (runs.length > 0 && !runs.some((run) => run.fingerprint === fingerprint)) return { ok: false, reason: 'stale' };
  const green = runs.findIndex((run) => run.verdict === 'pass' && run.fingerprint === fingerprint);
  if (green === -1) return { ok: false, reason: 'no green run' };
  const red = runs.findIndex((run) => run.verdict === 'fail' && run.fingerprint === fingerprint);
  if (red === -1 || red > green) return { ok: false, reason: 'never failed' };
  return { ok: true };
}
