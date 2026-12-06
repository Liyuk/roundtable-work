import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const DISPOSITIONS = ['blocking', 'in-scope-miss', 'out-of-scope', 'non-blocking'];
const NEEDS_EVIDENCE = ['blocking', 'in-scope-miss'];
const ROW_KEYS = ['disposition', 'evidence', 'finding_id', 'reason'];
const FENCE = /^```rt-triage[ \t]*\n([\s\S]*?)^```[ \t]*$/gm;
const SHA = /^[0-9a-f]{40,64}$/;
const PATH_LINE = /^\S+:\d+$/;
const COMMAND = /^(node|npm|pnpm|yarn)$/;

/** Parse the single `rt-triage` fenced block of reviewer output into triage rows; throws on anything unparseable. */
export function parseTriageRows(text, { now = () => new Date().toISOString() } = {}) {
  const blocks = [...String(text).matchAll(FENCE)];
  if (blocks.length !== 1) throw new TypeError(`expected exactly one rt-triage block, found ${blocks.length}`);
  const body = JSON.parse(blocks[0][1]);
  if (!Array.isArray(body)) throw new TypeError('rt-triage body must be a JSON array');
  const ids = new Set();
  const verifiedAt = now();
  return body.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('triage row must be an object');
    if (Object.keys(row).sort().join() !== ROW_KEYS.join()) throw new TypeError(`triage row must have exactly ${ROW_KEYS.join(', ')}`);
    if (!ROW_KEYS.every(key => typeof row[key] === 'string')) throw new TypeError('triage row fields must be strings');
    const { finding_id: id, disposition, reason, evidence } = row;
    if (!id) throw new TypeError('finding_id must be non-empty');
    if (ids.has(id)) throw new TypeError(`duplicate finding_id: ${id}`);
    ids.add(id);
    if (!DISPOSITIONS.includes(disposition)) throw new TypeError(`unknown disposition: ${disposition}`);
    if (!reason) throw new TypeError(`reason must be non-empty for ${id}`);
    if (NEEDS_EVIDENCE.includes(disposition) && !evidence) throw new TypeError(`${disposition} finding ${id} needs evidence`);
    return { finding_id: id, disposition, reason, evidence, verifiedAt };
  });
}

/** Deterministic checks on a round's rows: evidence leads with a SHA, path:line, or test command; a SHA must be the reviewed head; verifiedAt must not predate the latest commit. */
export function checkTriageRows(rows, { head, latestCommitAt }) {
  for (const { finding_id: id, disposition, evidence, verifiedAt } of rows) {
    if (latestCommitAt != null && !(Date.parse(verifiedAt) >= Date.parse(latestCommitAt))) throw new Error(`stale-timestamp:${id}`);
    if (!NEEDS_EVIDENCE.includes(disposition)) continue;
    const [ref, ...args] = evidence.trim().split(/\s+/);
    if (SHA.test(ref)) { if (ref !== head) throw new Error(`stale-sha:${id}`); }
    else if (!PATH_LINE.test(ref) && !(COMMAND.test(ref) && args.length)) throw new Error(`missing-evidence:${id}`);
  }
}

/** Return the stored triage rows for an issue; a missing file is an empty set, a malformed file throws. */
export async function loadTriageRows(file) {
  let text;
  try { text = await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const data = JSON.parse(text);
  if (data?.version !== 1 || !Array.isArray(data.rows)) throw new TypeError(`malformed triage file: ${file}`);
  return data.rows;
}

/** Merge a round's rows into the stored set for an issue (same finding_id replaces) and write atomically. */
export async function persistTriageRows({ file, issue, rows }) {
  const incoming = new Set(rows.map(row => row.finding_id));
  const kept = (await loadTriageRows(file)).filter(row => !incoming.has(row.finding_id));
  const data = { version: 1, issue, rows: [...kept, ...rows] };
  const temp = `${file}.${process.pid}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`);
  await rename(temp, file);
  return data.rows;
}

/** Production triage wiring for one issue: `previous` is the stored rows; `triage` parses a round's rows and persists them. */
export async function createTriageGate({ file, issue, latestCommitAt, reviewStartedAt = new Date().toISOString() }) {
  return {
    triage: async (result) => {
      const rows = parseTriageRows(result.rationale, { now: () => reviewStartedAt });
      checkTriageRows(rows, { head: result.head, latestCommitAt });
      await persistTriageRows({ file, issue, rows });
      return rows;
    },
    previous: await loadTriageRows(file),
  };
}
