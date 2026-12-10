/** Durable JSONL outbox at `~/.roundtable/outbox.jsonl` with idempotent enqueue and best-effort webhook flush. */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { readJsonlJournal } from './inbox.ts';
import { oneLine } from './redact.ts';
import { dataRoot } from './registry.ts';
import type { OutboxSink } from './supervisor-control.ts';

export const OUTBOX_FILE = 'outbox.jsonl';
const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

export type OutboxEntryInput = {
  id: string;
  channel: string;
  kind: string;
  payload: Record<string, unknown>;
};

export type OutboxRecord = OutboxEntryInput & { at: number };

export type OutboxAdapter = {
  deliver(entry: OutboxRecord): Promise<void> | void;
};

export type OutboxAdapterMap = Record<string, OutboxAdapter | undefined>;

export type OutboxFlushResult = {
  delivered: string[];
  failed: Array<{ id: string; channel: string; error: string }>;
  skipped: string[];
};

export type WebhookFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

export type ChannelWebhookConfig = string | { url: string; headers?: Record<string, string> };

type JournalLine =
  | { type: 'entry'; entry: OutboxRecord }
  | { type: 'delivered'; id: string; at: number };

export function outboxPath(home: string): string {
  return join(dataRoot(home), OUTBOX_FILE);
}

function parseOutboxLine(slice: Buffer): JournalLine {
  const line = JSON.parse(slice.toString('utf8')) as JournalLine;
  if (line.type !== 'entry' && line.type !== 'delivered') {
    throw new TypeError(`unknown outbox record: ${(line as { type?: string }).type}`);
  }
  return line;
}

function cloneRecord(entry: OutboxRecord): OutboxRecord {
  return {
    ...entry,
    payload: { ...entry.payload },
  };
}

function validateEntry(input: OutboxEntryInput): void {
  if (typeof input.id !== 'string' || input.id.length === 0) {
    throw new TypeError('outbox entry id must be a non-empty string');
  }
  if (typeof input.channel !== 'string' || input.channel.length === 0) {
    throw new TypeError('outbox entry channel must be a non-empty string');
  }
  if (typeof input.kind !== 'string' || input.kind.length === 0) {
    throw new TypeError('outbox entry kind must be a non-empty string');
  }
  if (typeof input.payload !== 'object' || input.payload === null || Array.isArray(input.payload)) {
    throw new TypeError('outbox entry payload must be a plain object');
  }
}

export function openOutbox(
  fileOrRoot: string,
  options: { now?: () => number } = {},
) {
  const file = fileOrRoot.endsWith('.jsonl') ? fileOrRoot : join(fileOrRoot, OUTBOX_FILE);
  const now = options.now ?? Date.now;
  const entries: OutboxRecord[] = [];
  const seen = new Set<string>();
  const deliveredSet = new Set<string>();

  for (const line of readJsonlJournal(file, parseOutboxLine)) {
    if (line.type === 'entry') {
      if (!seen.has(line.entry.id)) {
        seen.add(line.entry.id);
        entries.push(cloneRecord(line.entry));
      }
    } else {
      deliveredSet.add(line.id);
    }
  }

  const appendLine = (record: JournalLine) => {
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };

  const enqueue = (input: OutboxEntryInput): boolean => {
    validateEntry(input);
    if (seen.has(input.id)) return false;
    const stored: OutboxRecord = {
      id: input.id,
      channel: input.channel,
      kind: input.kind,
      payload: { ...input.payload },
      at: now(),
    };
    appendLine({ type: 'entry', entry: stored });
    seen.add(stored.id);
    entries.push(stored);
    return true;
  };

  const markDelivered = (id: string): void => {
    if (deliveredSet.has(id)) return;
    appendLine({ type: 'delivered', id, at: now() });
    deliveredSet.add(id);
  };

  const pending = (): OutboxRecord[] =>
    entries.filter((entry) => !deliveredSet.has(entry.id)).map(cloneRecord);

  const flush = async (
    adapters?: OutboxAdapterMap | null,
    flushOptions: { onNote?: (line: string) => void | Promise<void> } = {},
  ): Promise<OutboxFlushResult> => {
    const result: OutboxFlushResult = { delivered: [], failed: [], skipped: [] };
    if (!adapters) {
      result.skipped = pending().map((entry) => entry.id);
      return result;
    }
    for (const entry of pending()) {
      const adapter = adapters[entry.channel] ?? adapters.default;
      if (!adapter) {
        result.skipped.push(entry.id);
        continue;
      }
      try {
        await adapter.deliver(entry);
        markDelivered(entry.id);
        result.delivered.push(entry.id);
      } catch (err) {
        const error = oneLine(err instanceof Error ? err.message : String(err), 240);
        result.failed.push({ id: entry.id, channel: entry.channel, error });
        try {
          await flushOptions.onNote?.(`outbox delivery failed (${entry.id} -> ${entry.channel}): ${error}`);
        } catch {
          // best-effort logging must never throw
        }
      }
    }
    return result;
  };

  return {
    path: file,
    enqueue,
    entries: () => entries.map(cloneRecord),
    pending,
    delivered: (id: string) => deliveredSet.has(id),
    markDelivered,
    flush,
  };
}

export function createWebhookAdapter(
  config: ChannelWebhookConfig,
  options: { fetch?: WebhookFetch; timeoutMs?: number } = {},
): OutboxAdapter {
  const url = typeof config === 'string' ? config.trim() : config.url.trim();
  const customHeaders = typeof config === 'string' ? undefined : config.headers;
  const fetchFn: WebhookFetch = options.fetch ?? (globalThis.fetch as WebhookFetch);
  const timeoutMs = options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;

  return {
    async deliver(entry: OutboxRecord): Promise<void> {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...customHeaders,
        },
        body: JSON.stringify({
          id: entry.id,
          channel: entry.channel,
          kind: entry.kind,
          payload: entry.payload,
          at: entry.at,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`webhook HTTP ${res.status}`);
      }
    },
  };
}

function parseChannelConfig(raw: unknown): ChannelWebhookConfig | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const url = typeof row.url === 'string' ? row.url.trim() : '';
  if (!url) return null;
  let headers: Record<string, string> | undefined;
  if (row.headers && typeof row.headers === 'object' && !Array.isArray(row.headers)) {
    headers = {};
    for (const [k, v] of Object.entries(row.headers as Record<string, unknown>)) {
      if (typeof v === 'string') headers[k] = v;
    }
  }
  return headers ? { url, headers } : url;
}

export async function loadWebhookAdapters(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { fetch?: WebhookFetch; timeoutMs?: number } = {},
): Promise<OutboxAdapterMap> {
  const adapters: OutboxAdapterMap = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(dataRoot(home), 'supervisor.json'), 'utf8'));
  } catch {
    parsed = null;
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const row = parsed as Record<string, unknown>;
    if (row.channels && typeof row.channels === 'object' && !Array.isArray(row.channels)) {
      for (const [channel, cfg] of Object.entries(row.channels as Record<string, unknown>)) {
        const parsedCfg = parseChannelConfig(cfg);
        if (parsedCfg) {
          adapters[channel] = createWebhookAdapter(parsedCfg, options);
        }
      }
    }
    const fileWebhookUrl = typeof row.webhookUrl === 'string' ? row.webhookUrl.trim() : '';
    if (fileWebhookUrl && !adapters.default) {
      adapters.default = createWebhookAdapter(fileWebhookUrl, options);
    }
  }

  const envWebhookUrl = typeof env.ROUNDTABLE_WEBHOOK_URL === 'string' ? env.ROUNDTABLE_WEBHOOK_URL.trim() : '';
  if (envWebhookUrl) {
    adapters.default = createWebhookAdapter(envWebhookUrl, options);
  }

  return adapters;
}

export function createDefaultOutboxSink(
  home: string,
  options: {
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    fetch?: WebhookFetch;
    timeoutMs?: number;
    onNote?: (line: string) => void | Promise<void>;
  } = {},
): OutboxSink {
  const outbox = openOutbox(outboxPath(home), { now: options.now });
  return {
    enqueue(input) {
      return outbox.enqueue(input);
    },
    async flush() {
      const adapters = await loadWebhookAdapters(home, options.env, {
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
      });
      return outbox.flush(adapters, { onNote: options.onNote });
    },
  };
}
