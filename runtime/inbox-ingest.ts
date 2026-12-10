/** Inbound IM message validation, webhook payload parsing, and deduplicated supervisor inbox ingestion. */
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
