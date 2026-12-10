/** v2 idempotent JSONL outbox queue and pluggable webhook adapter for external notifications. */
export const OUTBOX_MODULE = 'outbox' as const;

export {
  createWebhookAdapter,
  openOutbox,
  outboxPath,
  type EnqueueOutboxInput,
  type FlushOptions,
  type FlushResult,
  type Outbox,
  type OutboxAdapter,
  type OutboxEntry,
  type OutboxFilter,
  type OutboxOptions,
  type OutboxSendResult,
  type OutboxStatus,
  type WebhookAdapterOptions,
} from './outbox-queue.ts';

export {
  createDefaultOutboxSink,
  loadWebhookAdapters,
  type ChannelWebhookConfig,
  type OutboxAdapterMap,
  type WebhookFetch,
} from './supervisor-outbox.ts';
