/** GitHub writer queue — implemented with outbox delivery rows. */
export const OUTBOX_MODULE = 'outbox' as const;
export {
  OUTBOX_FILE,
  createDefaultOutboxSink,
  createWebhookAdapter,
  loadWebhookAdapters,
  openOutbox,
  outboxPath,
  type ChannelWebhookConfig,
  type OutboxAdapter,
  type OutboxAdapterMap,
  type OutboxEntryInput,
  type OutboxFlushResult,
  type OutboxRecord,
  type WebhookFetch,
} from './supervisor-outbox.ts';
