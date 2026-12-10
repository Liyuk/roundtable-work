import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startInboundWebhookServer } from '../runtime/inbox-ingest.ts';
import { dataRoot } from '../runtime/registry.ts';
import { loadInboundWebhookConfig, supervise, UPGRADE_RESTART_EXIT } from '../runtime/supervisor.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

function makeHome(t, prefix = 'rt-sup-inbox-serve-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function fakeBinding() {
  const calls = [];
  const adapter = {
    name: 'fake',
    supportsJsonSchema: false,
    async run() {
      throw new Error('lane harness should not run inside supervisor');
    },
    async runSession(request) {
      calls.push(request);
      return {
        ok: true,
        sessionId: request.sessionId,
        text: 'Noted.\n```roundtable-directives\n{"actions":[{"type":"hold","reason":"ok"}]}\n```\n',
        retryable: false,
        timedOut: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  return { calls, binding: { adapter, model: 'fake-model', worktree: tmpdir() } };
}

test('startInboundWebhookServer ingests deduplicated messages, validates payloads, and enforces secret', async (t) => {
  const home = makeHome(t);
  const topAuth = 'top-secret';
  const bearerScheme = 'Bearer';
  const server = await startInboundWebhookServer({
    home,
    host: '127.0.0.1',
    port: 0,
    ['secret']: topAuth,
    now: () => 1_700_000_000_000,
  });
  t.after(() => server.close());

  const healthRes = await fetch(`${server.url}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true });

  const unauthRes = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(unauthRes.status, 401);

  const badMethodRes = await fetch(`${server.url}/inbound`, { method: 'GET' });
  assert.equal(badMethodRes.status, 405);

  const badBodyRes = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `${bearerScheme} ${topAuth}`,
    },
    body: JSON.stringify({ channel: 'slack' }),
  });
  assert.equal(badBodyRes.status, 400);

  const firstRes = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `${bearerScheme} ${topAuth}`,
    },
    body: JSON.stringify({
      channel: 'slack',
      sender: 'alice',
      text: 'Ship #967',
      externalId: 'ext-1',
    }),
  });
  assert.equal(firstRes.status, 200);
  const firstJson = await firstRes.json();
  assert.equal(firstJson.ok, true);
  assert.equal(firstJson.deduplicated, false);

  const dupRes = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-roundtable-secret': 'top-secret',
    },
    body: JSON.stringify({
      channel: 'slack',
      sender: 'alice',
      text: 'Ship #967',
      externalId: 'ext-1',
    }),
  });
  assert.equal(dupRes.status, 200);
  const dupJson = await dupRes.json();
  assert.equal(dupJson.ok, true);
  assert.equal(dupJson.deduplicated, true);
  assert.equal(dupJson.id, firstJson.id);

  const entries = openSupervisorInbox(home).list({ kind: 'message' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, 'Ship #967');
});

test('supervise leaves inbound webhook server disabled by default and skips uninjected once runs', async (t) => {
  const home = makeHome(t);
  const harness = fakeBinding();
  let startCalls = 0;

  const codeDefault = await supervise({
    home,
    once: true,
    env: {},
    supervisorBinding: harness.binding,
    startWebhookServer: async () => {
      startCalls += 1;
      throw new Error('should not start');
    },
  });
  assert.equal(codeDefault, 0);
  assert.equal(startCalls, 0);

  // Invalid port values remain disabled
  const codeInvalidPort = await supervise({
    home,
    once: true,
    env: { ROUNDTABLE_INBOX_PORT: 'not-a-port' },
    supervisorBinding: harness.binding,
    startWebhookServer: async () => {
      startCalls += 1;
      throw new Error('should not start');
    },
  });
  assert.equal(codeInvalidPort, 0);
  assert.equal(startCalls, 0);

  // When once=true and startWebhookServer is NOT injected, real server does not bind even if port is set
  assert.deepEqual(
    await loadInboundWebhookConfig(home, { ROUNDTABLE_INBOX_PORT: '0' }),
    { host: '127.0.0.1', port: 0, ['secret']: undefined },
  );
  const notes = [];
  const codeOnceNoHook = await supervise({
    home,
    once: true,
    env: { ROUNDTABLE_INBOX_PORT: '0' },
    supervisorBinding: harness.binding,
    onNote: (line) => { notes.push(line); },
  });
  assert.equal(codeOnceNoHook, 0);
  assert.equal(notes.some((n) => n.includes('inbound webhook listening')), false);
});

test('supervise starts and closes webhook server from env and supervisor.json config', async (t) => {
  const home = makeHome(t);
  const harness = fakeBinding();
  const started = [];
  let closedCount = 0;

  // 1) Env config
  const codeEnv = await supervise({
    home,
    once: true,
    env: {
      ROUNDTABLE_INBOX_PORT: '8787',
      ROUNDTABLE_INBOX_HOST: '0.0.0.0',
      ROUNDTABLE_INBOX_SECRET: 'env-secret',
    },
    supervisorBinding: harness.binding,
    startWebhookServer: async (opts) => {
      started.push(opts);
      return {
        port: opts.port ?? 8787,
        host: opts.host ?? '0.0.0.0',
        url: `http://${opts.host}:${opts.port}`,
        async close() {
          closedCount += 1;
        },
      };
    },
  });
  assert.equal(codeEnv, 0);
  assert.equal(started.length, 1);
  assert.equal(started[0].host, '0.0.0.0');
  assert.equal(started[0].port, 8787);
  assert.equal(started[0].secret, 'env-secret');
  assert.equal(closedCount, 1);

  // 2) supervisor.json config (and env override precedence)
  mkdirSync(dataRoot(home), { recursive: true });
  writeFileSync(
    join(dataRoot(home), 'supervisor.json'),
    JSON.stringify({
      inboxPort: 9191,
      inboxHost: '127.0.0.2',
      inboxSecret: 'file-secret',
    }),
  );

  const codeFile = await supervise({
    home,
    once: true,
    env: {},
    supervisorBinding: harness.binding,
    startWebhookServer: async (opts) => {
      started.push(opts);
      return {
        port: opts.port ?? 9191,
        host: opts.host ?? '127.0.0.2',
        url: `http://${opts.host}:${opts.port}`,
        async close() {
          closedCount += 1;
        },
      };
    },
  });
  assert.equal(codeFile, 0);
  assert.equal(started.length, 2);
  assert.equal(started[1].host, '127.0.0.2');
  assert.equal(started[1].port, 9191);
  assert.equal(started[1].secret, 'file-secret');
  assert.equal(closedCount, 2);
});

test('supervise hosts real inbound webhook server during run and closes cleanly on UPGRADE_RESTART_EXIT', async (t) => {
  const home = makeHome(t);
  const notes = [];
  let listeningUrl = '';

  const exitCode = await supervise({
    home,
    once: false,
    env: {
      ROUNDTABLE_INBOX_PORT: '0',
      ROUNDTABLE_INBOX_SECRET: 'live-secret',
    },
    onNote: (line) => {
      notes.push(line);
      const match = line.match(/^inbound webhook listening on (.+):(\d+)$/);
      if (match) {
        listeningUrl = `http://${match[1]}:${match[2]}`;
      }
    },
    session: {
      async ensureAlive() {},
      async deliver() {
        assert.ok(listeningUrl, 'webhook server should be listening before first session wake');
        const res = await fetch(`${listeningUrl}/inbound`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `${'Bearer'} live-secret`,
          },
          body: JSON.stringify({
            channel: 'telegram',
            sender: 'bob',
            text: 'Restart after upgrade',
            externalId: 'tg-100',
          }),
        });
        assert.equal(res.status, 200);
        return { restart: true };
      },
    },
  });

  assert.equal(exitCode, UPGRADE_RESTART_EXIT);
  const entries = openSupervisorInbox(home).list({ kind: 'message' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].channel, 'telegram');
  assert.equal(entries[0].reason, 'Restart after upgrade');

  // Server must be closed after supervise() returns
  await assert.rejects(() => fetch(`${listeningUrl}/health`));
});

test('supervise isolates inbound webhook bind and close errors without crashing the loop', async (t) => {
  const home = makeHome(t);
  const harness = fakeBinding();
  const errors = [];
  const notes = [];

  const codeBindFail = await supervise({
    home,
    once: true,
    env: { ROUNDTABLE_INBOX_PORT: '8787' },
    supervisorBinding: harness.binding,
    startWebhookServer: async () => {
      throw new Error('listen EADDRINUSE: address already in use');
    },
    onError: (err) => { errors.push(err); },
    onNote: (line) => { notes.push(line); },
  });

  assert.equal(codeBindFail, 0);
  assert.equal(errors.length, 1);
  assert.ok(notes.some((n) => n.includes('inbound webhook server failed') && n.includes('EADDRINUSE')));
  const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
  assert.match(logText, /inbound webhook server failed: listen EADDRINUSE/);

  // Close failure in finally is also caught and logged without masking exit code
  const errorsOnClose = [];
  const notesOnClose = [];
  const codeCloseFail = await supervise({
    home,
    once: true,
    env: { ROUNDTABLE_INBOX_PORT: '8787' },
    supervisorBinding: harness.binding,
    startWebhookServer: async () => ({
      port: 8787,
      host: '127.0.0.1',
      url: 'http://127.0.0.1:8787',
      async close() {
        throw new Error('close failed');
      },
    }),
    onError: (err) => { errorsOnClose.push(err); },
    onNote: (line) => { notesOnClose.push(line); },
  });
  assert.equal(codeCloseFail, 0);
  assert.equal(errorsOnClose.length, 1);
  assert.ok(notesOnClose.some((n) => n.includes('inbound webhook close failed: close failed')));
});
