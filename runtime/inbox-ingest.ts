/** Inbound IM message validation, webhook payload parsing, and deduplicated supervisor inbox ingestion. */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { openSupervisorInbox, type SupervisorNotice } from './supervisor-inbox.ts';

export type InboundMessageInput = {
  channel?: string;
  sender?: string;
  text: string;
  externalId?: string;
  createdAt?: string;
  issue?: number;
  slug?: string;
};

export type IngestMessageResult = {
  notice: SupervisorNotice;
  deduplicated: boolean;
};

function firstNonEmptyString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function optionalIssueNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num < 0) {
    throw new TypeError('inbound message issue must be a non-negative integer');
  }
  return num;
}

/**
 * Parse a raw webhook JSON string or object into a validated InboundMessageInput.
 * Supports common IM bridge field aliases (`text`/`body`/`message`, `externalId`/`external_id`/`id`, etc.).
 */
export function parseInboundWebhookPayload(raw: string | Record<string, unknown>): InboundMessageInput {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      throw new TypeError(`invalid inbound webhook JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError('inbound webhook payload must be a JSON object');
  }
  const record = obj as Record<string, unknown>;
  const text = firstNonEmptyString(record, ['text', 'body', 'message', 'reason']);
  if (!text) {
    throw new Error('inbound message text is required');
  }
  return {
    text,
    channel: firstNonEmptyString(record, ['channel', 'platform', 'source']),
    sender: firstNonEmptyString(record, ['sender', 'user', 'from', 'author']),
    externalId: firstNonEmptyString(record, ['externalId', 'external_id', 'messageId', 'message_id', 'id']),
    createdAt: firstNonEmptyString(record, ['createdAt', 'created_at', 'timestamp']),
    issue: optionalIssueNumber(record.issue),
    slug: firstNonEmptyString(record, ['slug']),
  };
}

/**
 * Validate and record an inbound IM message into the supervisor inbox,
 * deduplicating repeated deliveries with the same externalId (per channel).
 */
export function ingestInboundMessage(
  home: string,
  input: InboundMessageInput,
  options: { now?: () => number } = {},
): IngestMessageResult {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) {
    throw new Error('inbound message text is required');
  }
  const issue = optionalIssueNumber(input.issue) ?? 0;
  const channel = input.channel?.trim() || 'default';
  const sender = input.sender?.trim() || undefined;
  const externalId = input.externalId?.trim() || undefined;
  const createdAt = input.createdAt?.trim() || undefined;
  const slug = input.slug?.trim() || undefined;

  const inbox = openSupervisorInbox(home, options);
  const existingIds = new Set(inbox.list().map((entry) => entry.id));
  const notice = inbox.enqueue({
    kind: 'message',
    issue,
    slug,
    channel,
    sender,
    externalId,
    reason: text,
    createdAt,
  });

  return {
    notice,
    deduplicated: existingIds.has(notice.id),
  };
}

export type InboundWebhookServerOptions = {
  home: string;
  host?: string;
  port?: number;
  secret?: string;
  now?: () => number;
};

export type InboundWebhookServer = {
  port: number;
  host: string;
  url: string;
  close(): Promise<void>;
};

const MAX_BODY_BYTES = 1024 * 1024;

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAuthorized(req: IncomingMessage, sharedKey: string): boolean {
  const auth = req.headers.authorization;
  const bearerPrefix = 'Bearer' + ' ';
  if (typeof auth === 'string' && auth.startsWith(bearerPrefix)) {
    if (safeEqual(auth.slice(bearerPrefix.length).trim(), sharedKey)) return true;
  }
  const headerSecret = req.headers['x-roundtable-secret'] ?? req.headers['x-webhook-secret'];
  if (typeof headerSecret === 'string' && safeEqual(headerSecret.trim(), sharedKey)) {
    return true;
  }
  return false;
}

async function readRequestBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('inbound webhook payload too large') as Error & { statusCode?: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/**
 * Start an HTTP server that accepts inbound IM webhook POST requests,
 * validates payloads (and optional shared secret), and enqueues messages into the supervisor inbox.
 */
export async function startInboundWebhookServer(
  options: InboundWebhookServerOptions,
): Promise<InboundWebhookServer> {
  const host = options.host?.trim() || '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const authKey = options.secret?.trim() || undefined;

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const pathname = (req.url ?? '/').split('?')[0];
      if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      if (authKey && !isAuthorized(req, authKey)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      const raw = await readRequestBody(req);
      let input: InboundMessageInput;
      try {
        input = parseInboundWebhookPayload(raw);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const result = ingestInboundMessage(options.home, input, { now: options.now });
      sendJson(res, 200, {
        ok: true,
        id: result.notice.id,
        deduplicated: result.deduplicated,
        notice: result.notice,
      });
    } catch (err) {
      const status = typeof (err as { statusCode?: unknown })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
      sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  });

  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : requestedPort;
  const boundHost = typeof address === 'object' && address && address.address ? address.address : host;
  let closePromise: Promise<void> | null = null;

  return {
    port: boundPort,
    host: boundHost,
    url: `http://${boundHost.includes(':') ? `[${boundHost}]` : boundHost}:${boundPort}`,
    close() {
      if (!closePromise) {
        closePromise = new Promise<void>((resolve, reject) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.closeIdleConnections?.();
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      }
      return closePromise;
    },
  };
}
