// Append-only decision trace (show-me-your-work contract, practice/fallback/show-me-your-work.md). A superseding decision is a new row.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DECISION_TRACE_PATH = '.roundtable/state/decision-trace.tsv';
export const COLUMNS = ['ts', 'phase', 'decision', 'why', 'evidence', 'result'];

const cell = (value) => String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();

export function appendDecision({ phase, decision, why, evidence, result }, root = process.cwd()) {
  const file = join(root, DECISION_TRACE_PATH);
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) appendFileSync(file, `${COLUMNS.join('\t')}\n`);
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const row = [ts, phase, decision, why, cell(evidence) || 'evidence: none', result];
  appendFileSync(file, `${row.map(cell).join('\t')}\n`);
  return file;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, phase, decision, why, evidence, result] = process.argv.slice(2);
  appendDecision({ phase, decision, why, evidence, result }, root);
}
