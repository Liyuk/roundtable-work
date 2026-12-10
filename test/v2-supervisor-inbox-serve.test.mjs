import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ingestInboundMessage } from '../runtime/inbox-ingest.ts';
import { supervise, UPGRADE_RESTART_EXIT } from '../runtime/supervisor.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('supervise wakes immediately from cycleMs sleep when inbound webhook receives a new message', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-inbox-wake-'));
  try {
    let now = 1_700_000_000_000;
    let serverUrl = '';
    const serverReady = deferred();
    const firstDeliver = deferred();
    const secondDeliver = deferred();
    let deliverCount = 0;

    const supervisePromise = supervise({
      home,
      cycleMs: 60_000,
      now: () => {
        now += 1000;
        return now;
      },
      inboundWebhook: { host: '127.0.0.1', port: 0 },
      onWebhookServerReady: (server) => {
        serverUrl = server.url;
        serverReady.resolve();
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          deliverCount += 1;
          if (deliverCount === 1) {
            firstDeliver.resolve();
            return;
          }
          if (deliverCount === 2) {
            secondDeliver.resolve();
            return { restart: true };
          }
        },
      },
    });

    await serverReady.promise;
    await firstDeliver.promise;

    const startedAt = Date.now();
    const res = await fetch(serverUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'msg-wake-1',
        text: 'Deploy release?',
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.deduplicated, false);

    await secondDeliver.promise;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 5000, `expected immediate wake, took ${elapsedMs}ms`);

    const code = await supervisePromise;
    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(deliverCount, 2);

    const stored = openSupervisorInbox(home).list({ kind: 'message' });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].externalId, 'msg-wake-1');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise ignores duplicate webhook deliveries (deduplicated: true) and only wakes on new externalId', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-inbox-dup-'));
  try {
    let now = 1_700_000_000_000;
    let serverUrl = '';
    const serverReady = deferred();
    const firstDeliver = deferred();
    const secondDeliver = deferred();
    const thirdDeliver = deferred();
    let deliverCount = 0;

    const supervisePromise = supervise({
      home,
      cycleMs: 60_000,
      now: () => {
        now += 1000;
        return now;
      },
      inboundWebhook: { host: '127.0.0.1', port: 0 },
      onWebhookServerReady: (server) => {
        serverUrl = server.url;
        serverReady.resolve();
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          deliverCount += 1;
          if (deliverCount === 1) firstDeliver.resolve();
          if (deliverCount === 2) secondDeliver.resolve();
          if (deliverCount === 3) {
            thirdDeliver.resolve();
            return { restart: true };
          }
        },
      },
    });

    await serverReady.promise;
    await firstDeliver.promise;

    // First delivery wakes immediately.
    const res1 = await fetch(serverUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'dup-1',
        text: 'Hello once',
      }),
    });
    assert.equal(res1.status, 200);
    assert.equal((await res1.json()).deduplicated, false);
    await secondDeliver.promise;

    // Duplicate delivery with same externalId must NOT trigger another wake.
    const res2 = await fetch(serverUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'dup-1',
        text: 'Hello once',
      }),
    });
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).deduplicated, true);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(deliverCount, 2);

    // A new externalId wakes immediately and exits on restart.
    const res3 = await fetch(serverUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'dup-2',
        text: 'Second message',
      }),
    });
    assert.equal(res3.status, 200);
    assert.equal((await res3.json()).deduplicated, false);
    await thirdDeliver.promise;

    const code = await supervisePromise;
    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(deliverCount, 3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise preserves deps.sleep override and ignores onMessage wakes in deps.once mode', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-inbox-deps-'));
  try {
    let now = 1_700_000_000_000;
    const sleeps = [];
    let capturedOnMessage;
    let closedCount = 0;
    let deliverCount = 0;
    const secondSleepStarted = deferred();

    const supervisePromise = supervise({
      home,
      cycleMs: 4321,
      now: () => {
        now += 1000;
        return now;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 1) {
          // Normal custom sleep resolves on its own.
          return;
        }
        secondSleepStarted.resolve();
        // Hang until woken by onMessage.
        await new Promise(() => {});
      },
      startWebhookServer: async (options) => {
        capturedOnMessage = options.onMessage;
        return {
          server: {},
          host: options.host ?? '127.0.0.1',
          port: 0,
          url: 'http://127.0.0.1:0',
          close: async () => {
            closedCount += 1;
          },
        };
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          deliverCount += 1;
          if (deliverCount === 2) {
            return { restart: true };
          }
        },
      },
    });

    await secondSleepStarted.promise;
    assert.deepEqual(sleeps, [4321, 4321]);
    assert.equal(deliverCount, 1);

    // Deduplicated message must not wake the pending custom sleep.
    await capturedOnMessage({
      deduplicated: true,
      notice: { id: 'n1', kind: 'message', text: 'dup', createdAt: new Date(now).toISOString() },
      message: { text: 'dup' },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(deliverCount, 1);
    assert.equal(sleeps.length, 2);

    // Non-deduplicated message wakes the pending custom sleep immediately.
    const ingested = ingestInboundMessage(home, {
      text: 'fresh',
      channel: 'slack',
      sender: 'alice',
      externalId: 'fresh-1',
    }, { now: () => now });
    await capturedOnMessage({
      deduplicated: ingested.deduplicated,
      notice: ingested.notice,
      message: { text: 'fresh' },
    });

    const code = await supervisePromise;
    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(deliverCount, 2);
    assert.equal(closedCount, 1);

    // deps.once mode: onMessage during deliver does not cause an extra cycle or leak server.
    let onceDeliverCount = 0;
    let onceClosed = 0;
    const onceCode = await supervise({
      home,
      once: true,
      now: () => now + 10_000,
      startWebhookServer: async (options) => ({
        server: {},
        host: '127.0.0.1',
        port: 0,
        url: 'http://127.0.0.1:0',
        close: async () => {
          onceClosed += 1;
        },
        _onMessage: options.onMessage,
      }),
      onWebhookServerReady: async (srv) => {
        await srv._onMessage({
          deduplicated: false,
          notice: { id: 'n3', kind: 'message', text: 'once', createdAt: new Date(now).toISOString() },
          message: { text: 'once' },
        });
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          onceDeliverCount += 1;
        },
      },
    });
    assert.equal(onceCode, 0);
    assert.equal(onceDeliverCount, 1);
    assert.equal(onceClosed, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
