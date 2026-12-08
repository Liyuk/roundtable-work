/** v2 inbox journal: append-only rows in `.roundtable/state/inbox.jsonl`, deduped by id, with replayed effects. */
import { closeSync, existsSync, ftruncateSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const INBOX_MODULE = 'inbox' as const;
export const STATE_DIR = '.roundtable/state';
export const INBOX_FILE = 'inbox.jsonl';

export type InboxRow = { id: string; kind: string; body: Record<string, unknown> };
export type InboxResolutionAction = 'answer' | 'resume' | 'unblock' | 'block' | 'timeout_default';
export type InboxResolution = { action: InboxResolutionAction; reply?: string; resolvedBy?: 'owner' | 'owner-proxy' | 'timeout' | 'supervisor'; note?: string };
export type StoredInboxResolution = InboxResolution & { at: number };
type StoredRow = InboxRow & { at: number };

export function inboxPath(root: string, stateDir = defaultStateDir(root)): string { return join(stateDir, INBOX_FILE); }
export function defaultStateDir(root: string): string { return join(root, STATE_DIR); }
export function hasActiveClaim(inbox: Pick<ReturnType<typeof openInbox>, 'rows' | 'applied'>): boolean {
  return inbox.rows().some((row) => row.kind === 'claim' && !inbox.applied(row.id));
}

type Line =
  | { type: 'row'; id: string; kind: string; body: Record<string, unknown>; at: number }
  | { type: 'applied'; id: string; at: number }
  | { type: 'resolved'; id: string; resolution: InboxResolution; at: number }
  | { type: 'resumed'; id: string; at: number };

export function openInbox(root: string, { stateDir = defaultStateDir(root) } = {}) {
  const file = inboxPath(root, stateDir);
  const rows = new Map<string, StoredRow>();
  const applied = new Set<string>();
  const resolvedMap = new Map<string, StoredInboxResolution>();
  const resumedSet = new Set<string>();

  for (const line of readJsonlJournal(file, parseInboxLine)) {
    if (line.type === 'row') rows.set(line.id, { id: line.id, kind: line.kind, body: line.body, at: line.at });
    else if (line.type === 'applied') applied.add(line.id);
    else if (line.type === 'resolved') resolvedMap.set(line.id, { ...line.resolution, at: line.at });
    else if (line.type === 'resumed') resumedSet.add(line.id);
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
    if (typeof row.id !== 'string' || row.id.length === 0) throw new TypeError('id must be a non-empty string');
    if (typeof row.kind !== 'string' || row.kind.length === 0) throw new TypeError('kind must be a non-empty string');
    if (typeof row.body !== 'object' || row.body === null || Array.isArray(row.body)) throw new TypeError('body must be a plain object');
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

  const resolve = (id: string, resolution: InboxResolution): boolean => {
    if (!rows.has(id) || resolvedMap.has(id)) return false;
    const at = Date.now();
    appendLine({ type: 'resolved', id, resolution, at });
    resolvedMap.set(id, { ...resolution, at });
    markApplied(id);
    return true;
  };

  const markResumed = (id: string) => {
    if (resumedSet.has(id)) return;
    appendLine({ type: 'resumed', id, at: Date.now() });
    resumedSet.add(id);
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

  const sortedRows = () => [...rows.values()].sort((a, b) => a.at - b.at).map((row) => ({ id: row.id, kind: row.kind, body: row.body }));
  const isIntervention = (kind: string) => kind === 'lane_ask' || kind === 'lane_block';

  return {
    append, replay, markApplied, resolve, markResumed,
    resolved: (id: string) => resolvedMap.get(id),
    resumed: (id: string) => resumedSet.has(id),
    unresolved: (kind?: 'lane_ask' | 'lane_block') => sortedRows().filter((r) => !resolvedMap.has(r.id) && (kind ? r.kind === kind : isIntervention(r.kind))),
    pendingResumes: () => sortedRows().filter((r) => isIntervention(r.kind) && resolvedMap.has(r.id) && !resumedSet.has(r.id)).map((row) => ({ row, resolution: resolvedMap.get(row.id)! })),
    row: (id: string) => { const hit = rows.get(id); return hit ? { id: hit.id, kind: hit.kind, body: hit.body } : undefined; },
    rows: sortedRows,
    applied: (id: string) => applied.has(id),
    path: file,
  };
}

export type InboxHandle = ReturnType<typeof openInbox>;

/** Load a JSONL journal, truncating a torn final line; corrupt middle lines throw. */
export function readJsonlJournal<T>(file: string, parseLine: (slice: Buffer) => T): T[] {
  if (!existsSync(file)) return [];
  const buf = readFileSync(file);
  if (buf.length === 0) return [];

  const out: T[] = [];
  let start = 0;
  let validEnd = 0;

  while (start < buf.length) {
    const newline = buf.indexOf(0x0a, start);
    if (newline === -1) break;
    const slice = buf.subarray(start, newline);
    start = newline + 1;
    if (slice.length === 0) {
      validEnd = start;
      continue;
    }
    out.push(parseLine(slice));
    validEnd = start;
  }

  if (validEnd < buf.length) {
    truncateJsonlFile(file, validEnd);
  }
  return out;
}

function parseInboxLine(slice: Buffer): Line {
  const line = JSON.parse(slice.toString('utf8')) as Line;
  if (line.type !== 'row' && line.type !== 'applied' && line.type !== 'resolved' && line.type !== 'resumed') {
    throw new TypeError(`unknown inbox record type: ${(line as { type?: string }).type}`);
  }
  return line;
}

function truncateJsonlFile(file: string, length: number) {
  const fd = openSync(file, 'r+');
  try {
    ftruncateSync(fd, length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}