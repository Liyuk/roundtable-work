/** Inbound IM webhook payload parsing, supervisor-inbox ingestion, and local HTTP receiver. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { openSupervisorInbox, type SupervisorInbox, type SupervisorNotice } from './supervisor-inbox.ts';

export const DEFAULT_INBOUND_MAX_BYTES = 65536;

export type InboundWebhookMessage = {
  channel?: string;
  sender?: string;
  externalId?: string;
  reason: string;
  issue: number;
  slug?: string;
  title?: string;
  createdAt?: string;
};

export type IngestInboundResult = {
  notice: SupervisorNotice;
  deduplicated: boolean;
};

export type InboundWebhookEvent = {
  notice: SupervisorNotice;
  deduplicated: boolean;
  message: InboundWebhookMessage;
};

export type InboundWebhookHandlerOptions = {
  home: string;
  secret?: string;
  maxBytes?: number;
  now?: () => number;
  inbox?: SupervisorInbox;
  onMessage?: (event: InboundWebhookEvent) => void | Promise<void>;
};

export type InboundWebhookServerOptions = InboundWebhookHandlerOptions & {
  host?: string;
  port?: number;
};

export type InboundWebhookServer = {
  server: Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
};

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`payload exceeds ${limit} byte limit`);
    this.name = 'PayloadTooLargeError';
  }
}

function optionalTrimmedString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new TypeError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Parse and validate an inbound IM webhook JSON payload into a normalized message. */
export function parseInboundWebhookPayload(payload: unknown): InboundWebhookMessage {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new TypeError('webhook payload must be a JSON object');
  }
  const record = payload as Record<string, unknown>;

  const rawText = record.reason ?? record.text ?? record.message ?? record.body ?? record.content;
  const reason = optionalTrimmedString(rawText, 'reason');
  if (!reason) {
    throw new TypeError('webhook payload requires a non-empty reason or text field');
  }

  let issue = 0;
  if (record.issue !== undefined && record.issue !== null) {
    if (typeof record.issue !== 'number' || !Number.isInteger(record.issue) || record.issue < 0) {
      throw new TypeError('issue must be a non-negative integer');
    }
    issue = record.issue;
  }

  const channel = optionalTrimmedString(record.channel, 'channel');
  const sender = optionalTrimmedString(record.sender, 'sender');
  const externalId = optionalTrimmedString(record.externalId ?? record.external_id, 'externalId');
  const slug = optionalTrimmedString(record.slug, 'slug');
  const title = optionalTrimmedString(record.title, 'title');
  const createdAt = optionalTrimmedString(record.createdAt, 'createdAt');

  return {
    reason,
    issue,
    ...(channel ? { channel } : {}),
    ...(sender ? { sender } : {}),
    ...(externalId ? { externalId } : {}),
    ...(slug ? { slug } : {}),
    ...(title ? { title } : {}),
    ...(createdAt ? { createdAt } : {}),
  };
}

/** Ingest a parsed or raw inbound webhook message into supervisor-inbox with externalId deduplication. */
export function ingestInboundMessage(
  home: string,
  input: InboundWebhookMessage | unknown,
  options: { now?: () => number; inbox?: SupervisorInbox } = {},
): IngestInboundResult {
  const message = parseInboundWebhookPayload(input);
  const inbox = options.inbox ?? openSupervisorInbox(home, { now: options.now });
  const existingIds = new Set(inbox.list().map((entry) => entry.id));

  const notice = inbox.enqueue({
    kind: 'message',
    issue: message.issue,
    reason: message.reason,
    ...(message.slug ? { slug: message.slug } : {}),
    ...(message.title ? { title: message.title } : {}),
    ...(message.channel ? { channel: message.channel } : {}),
    ...(message.sender ? { sender: message.sender } : {}),
    ...(message.externalId ? { externalId: message.externalId } : {}),
    ...(message.createdAt ? { createdAt: message.createdAt } : {}),
  });

  return {
    notice,
    deduplicated: existingIds.has(notice.id),
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function extractRequestSecret(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  const secretHeader = req.headers['x-roundtable-secret'];
  if (typeof secretHeader === 'string') {
    const trimmed = secretHeader.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function verifySecret(req: IncomingMessage, secret: string | undefined): boolean {
  if (!secret) return true;
  const provided = extractRequestSecret(req);
  if (!provided) return false;
  return timingSafeEqual(sha256(provided), sha256(secret));
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return Promise.reject(new PayloadTooLargeError(maxBytes));
    }
  }

  return new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        rejectBody(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks));
    });

    req.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

/** Handle a single HTTP webhook request against supervisor-inbox. */
export async function handleInboundWebhookRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: InboundWebhookHandlerOptions,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' });
    return;
  }

  if (!verifySecret(req, options.secret)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  const maxBytes = options.maxBytes ?? DEFAULT_INBOUND_MAX_BYTES;
  let rawBody: Buffer;
  try {
    rawBody = await readRequestBody(req, maxBytes);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { ok: false, error: err.message });
      return;
    }
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return;
  }

  let parsed: unknown;
  try {
    const text = rawBody.toString('utf8').trim();
    if (!text) throw new Error('empty request body');
    parsed = JSON.parse(text);
  } catch {
    sendJson(res, 400, { ok: false, error: 'invalid JSON payload' });
    return;
  }

  let message: InboundWebhookMessage;
  try {
    message = parseInboundWebhookPayload(parsed);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return;
  }

  try {
    const { notice, deduplicated } = ingestInboundMessage(options.home, message, {
      now: options.now,
      inbox: options.inbox,
    });
    await options.onMessage?.({ notice, deduplicated, message });
    sendJson(res, 200, { ok: true, id: notice.id, deduplicated });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Start a lightweight local HTTP server that ingests authenticated JSON webhook POSTs into supervisor-inbox. */
export async function startInboundWebhookServer(
  options: InboundWebhookServerOptions,
): Promise<InboundWebhookServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const maxBytes = options.maxBytes ?? DEFAULT_INBOUND_MAX_BYTES;

  const server = createServer((req, res) => {
    void handleInboundWebhookRequest(req, res, {
      home: options.home,
      secret: options.secret,
      maxBytes,
      now: options.now,
      inbox: options.inbox,
      onMessage: options.onMessage,
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address() as { address: string; port: number };
  const boundHost = address.address;
  const boundPort = address.port;
  const formattedHost = boundHost.includes(':') ? `[${boundHost}]` : boundHost;
  const url = `http://${formattedHost}:${boundPort}`;

  const close = () =>
    new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });

  return {
    server,
    host: boundHost,
    port: boundPort,
    url,
    close,
  };
}
