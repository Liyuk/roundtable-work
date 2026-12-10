/** Webhook adapter config loading and default OutboxSink wiring for the v2 supervisor. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createWebhookAdapter,
  openOutbox,
  outboxPath,
  type OutboxAdapter,
} from './outbox-queue.ts';
import { oneLine } from './redact.ts';
import { dataRoot } from './registry.ts';
import type { OutboxSink } from './supervisor-control.ts';

export type OutboxAdapterMap = Record<string, OutboxAdapter | undefined>;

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

function parseChannelConfig(raw: unknown): { url: string; headers?: Record<string, string> } | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { url: trimmed } : null;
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
  return headers ? { url, headers } : { url };
}

function buildWebhookAdapter(
  config: { url: string; headers?: Record<string, string> },
  options: { fetch?: WebhookFetch; timeoutMs?: number },
): OutboxAdapter {
  return createWebhookAdapter(config.url, {
    headers: config.headers,
    timeoutMs: options.timeoutMs,
    ...(options.fetch ? { fetch: options.fetch as unknown as typeof globalThis.fetch } : {}),
  });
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
          adapters[channel] = buildWebhookAdapter(parsedCfg, options);
        }
      }
    }
    const fileWebhookUrl = typeof row.webhookUrl === 'string' ? row.webhookUrl.trim() : '';
    if (fileWebhookUrl && !adapters.default) {
      adapters.default = buildWebhookAdapter({ url: fileWebhookUrl }, options);
    }
  }

  const envWebhookUrl = typeof env.ROUNDTABLE_WEBHOOK_URL === 'string' ? env.ROUNDTABLE_WEBHOOK_URL.trim() : '';
  if (envWebhookUrl) {
    adapters.default = buildWebhookAdapter({ url: envWebhookUrl }, options);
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
      const resolvedAdapters: OutboxAdapterMap = { ...adapters };
      if (adapters.default) {
        for (const entry of outbox.pending()) {
          if (!resolvedAdapters[entry.channel]) {
            resolvedAdapters[entry.channel] = adapters.default;
          }
        }
      }
      const result = await outbox.flush(resolvedAdapters, { now: options.now });
      for (const id of [...result.retried, ...result.deadLettered]) {
        const entry = outbox.get(id);
        const error = oneLine(entry?.lastError ?? 'delivery failed', 240);
        try {
          await options.onNote?.(`outbox delivery failed (${id} -> ${entry?.channel ?? 'unknown'}): ${error}`);
        } catch {
          // best-effort logging must never throw
        }
      }
      return result;
    },
  };
}
