/** v2 inbox journal: append-only rows in `.roundtable/state/inbox.jsonl`, deduped by id, with replayed effects. */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const INBOX_MODULE = 'inbox' as const;
export const STATE_DIR = '.roundtable/state';
export const INBOX_FILE = 'inbox.jsonl';

export type InboxRow = {
  id: string;
  kind: string;
  body: Record<string, unknown>;
};

type StoredRow = InboxRow & { at: number };

export function inboxPath(root: string, stateDir = defaultStateDir(root)): string {
  return join(stateDir, INBOX_FILE);
}

export function defaultStateDir(root: string): string {
  return join(root, STATE_DIR);
}

type Line =
  | { type: 'row'; id: string; kind: string; body: Record<string, unknown>; at: number }
  | { type: 'applied'; id: string; at: number };

export function openInbox(root: string, { stateDir = defaultStateDir(root) } = {}) {
  const file = inboxPath(root, stateDir);
  const rows = new Map<string, StoredRow>();
  const applied = new Set<string>();

  for (const line of loadLines(file)) {
    if (line.type === 'row') {
      rows.set(line.id, { id: line.id, kind: line.kind, body: line.body, at: line.at });
    } else {
      applied.add(line.id);
    }
  }

  const appendLine = (record: Line) => {
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };

  const append = (row: InboxRow): boolean => {
    if (typeof row.id !== 'string' || row.id.length === 0) {
      throw new TypeError('id must be a non-empty string');
    }
    if (typeof row.kind !== 'string' || row.kind.length === 0) {
      throw new TypeError('kind must be a non-empty string');
    }
    if (typeof row.body !== 'object' || row.body === null || Array.isArray(row.body)) {
      throw new TypeError('body must be a plain object');
    }
    if (rows.has(row.id)) return false;
    const stored: StoredRow = { id: row.id, kind: row.kind, body: row.body, at: Date.now() };
    appendLine({ type: 'row', ...stored });
    rows.set(stored.id, stored);
    return true;
  };

  const markApplied = (id: string) => {
    if (applied.has(id)) return;
    appendLine({ type: 'applied', id, at: Date.now() });
    applied.add(id);
  };

  const replay = async (effect: (row: InboxRow) => void | Promise<void>) => {
    const pending = [...rows.values()]
      .filter((row) => !applied.has(row.id))
      .sort((a, b) => a.at - b.at);
    for (const row of pending) {
      await effect({ id: row.id, kind: row.kind, body: row.body });
      markApplied(row.id);
    }
  };

  return {
    append,
    replay,
    row: (id: string) => {
      const hit = rows.get(id);
      return hit ? { id: hit.id, kind: hit.kind, body: hit.body } : undefined;
    },
    rows: () =>
      [...rows.values()]
        .sort((a, b) => a.at - b.at)
        .map((row) => ({ id: row.id, kind: row.kind, body: row.body })),
    applied: (id: string) => applied.has(id),
    path: file,
  };
}

function loadLines(file: string): Line[] {
  if (!existsSync(file)) return [];
  const chunks = readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
  const out: Line[] = [];
  for (let i = 0; i < chunks.length; i++) {
    let line: Line;
    try {
      line = JSON.parse(chunks[i]) as Line;
    } catch (error) {
      if (i === chunks.length - 1) continue;
      throw error;
    }
    if (line.type !== 'row' && line.type !== 'applied') {
      throw new TypeError(`unknown inbox record type: ${(line as { type?: string }).type}`);
    }
    out.push(line);
  }
  return out;
}