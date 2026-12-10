import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { addProject, emptyState, saveState } from '../runtime/registry.ts';
import {
  buildSupervisorPrompt,
  deliverSupervisorWake,
  executeSupervisorActions,
  runSupervisorChat,
} from '../runtime/supervisor-control.ts';
import {
  createInMemorySupervisorInbox,
  openSupervisorInbox,
} from '../runtime/supervisor-inbox.ts';

function fakeBinding(decide) {
  const calls = [];
  const adapter = {
    name: 'fake',
    supportsJsonSchema: false,
    async run() {
      throw new Error('lane harness should not run inside the supervisor session');
    },
    async runSession(request) {
      calls.push(request);
      return {
        ok: true,
        sessionId: request.sessionId,
        text: decide(request, calls.length),
        retryable: false,
        timedOut: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  return { calls, binding: { adapter, model: 'fake-model', worktree: tmpdir() } };
}

function fakeForge(issues = []) {
  const comments = [];
  return {
    comments,
    async listIssues() {
      return issues;
    },
    async addLabels(number, labels) {
      const issue = issues.find((row) => row.number === number);
      if (issue) issue.labels = [...new Set([...issue.labels, ...labels])];
    },
    async removeLabels(number, labels) {
      const issue = issues.find((row) => row.number === number);
      if (issue) issue.labels = issue.labels.filter((label) => !labels.includes(label));
    },
    async comment(number, body) {
      comments.push({ number, body });
    },
    async listComments() {
      return [];
    },
    async findPull() {
      return null;
    },
    async checks() {
      return [];
    },
    async createIssue() {
      throw new Error('not implemented');
    },
    async closeIssue() {},
  };
}

function fence(actions) {
  return `Noted.\n\`\`\`roundtable-directives\n${JSON.stringify({ actions })}\n\`\`\`\n`;
}

function createRecordingOutbox() {
  const entries = new Map();
  const enqueueCalls = [];
  let flushes = 0;
  return {
    entries,
    enqueueCalls,
    get flushes() {
      return flushes;
    },
    sink: {
      enqueue(input) {
        enqueueCalls.push(input);
        if (entries.has(input.id)) return false;
        entries.set(input.id, input);
        return true;
      },
      async flush() {
        flushes += 1;
      },
    },
  };
}

test('supervisor-inbox supports message entries with channel, sender, and externalId deduplication', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-im-'));
  try {
    let now = 1_700_000_000_000;
    const inbox = openSupervisorInbox(home, { now: () => now });

    const first = inbox.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'slack',
      sender: 'alice',
      externalId: 'slack-ts-1001',
      reason: 'Can we deploy #42?',
    });
    assert.equal(first.kind, 'message');
    assert.equal(first.channel, 'slack');
    assert.equal(first.sender, 'alice');
    assert.equal(first.externalId, 'slack-ts-1001');
    assert.equal(first.status, 'pending');

    // Repeated webhook delivery with the same externalId must return the existing entry
    now += 1000;
    const duplicate = inbox.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'slack',
      sender: 'alice',
      externalId: 'slack-ts-1001',
      reason: 'Can we deploy #42?',
    });
    assert.equal(duplicate.id, first.id);
    assert.equal(inbox.list({ kind: 'message' }).length, 1);

    // Distinct message on the same issue/channel with a different externalId creates a second entry
    const second = inbox.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'slack',
      sender: 'bob',
      externalId: 'slack-ts-1002',
      reason: 'Status update?',
    });
    assert.notEqual(second.id, first.id);
    assert.equal(inbox.list({ kind: 'message' }).length, 2);

    // Same externalId on a different channel does not collide
    const otherChannel = inbox.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'telegram',
      sender: 'alice',
      externalId: 'slack-ts-1001',
      reason: 'Telegram message',
    });
    assert.notEqual(otherChannel.id, first.id);
    assert.equal(inbox.list({ kind: 'message' }).length, 3);

    // Resolving a message still deduplicates repeated webhook deliveries after restart
    const resolved = inbox.reply(first.id, { reply: 'Hold #42 for now', by: 'supervisor' });
    assert.equal(resolved?.status, 'resolved');

    const reopened = openSupervisorInbox(home, { now: () => now + 5000 });
    const afterRestart = reopened.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'slack',
      sender: 'alice',
      externalId: 'slack-ts-1001',
      reason: 'Can we deploy #42?',
    });
    assert.equal(afterRestart.id, first.id);
    assert.equal(afterRestart.status, 'resolved');
    assert.equal(reopened.list({ kind: 'message' }).length, 3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervisor-inbox allows multiple messages without externalId while keeping block/ask deduped', () => {
  const inbox = createInMemorySupervisorInbox({ now: () => 1_700_000_000_000 });
  const m1 = inbox.enqueue({ kind: 'message', issue: 0, channel: 'slack', sender: 'a', reason: 'hi' });
  const m2 = inbox.enqueue({ kind: 'message', issue: 0, channel: 'slack', sender: 'b', reason: 'yo' });
  assert.notEqual(m1.id, m2.id);
  assert.equal(inbox.pending().length, 2);

  const b1 = inbox.enqueue({ kind: 'block', issue: 12, slug: 'acme__widget', reason: 'stuck' });
  const b2 = inbox.enqueue({ kind: 'block', issue: 12, slug: 'acme__widget', reason: 'stuck again' });
  assert.equal(b1.id, b2.id);
});

test('deliverSupervisorWake emits idempotent ask/block outbox entries and routes inbound message replies', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-wake-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    const askNotice = inbox.enqueue({
      kind: 'ask',
      issue: 12,
      slug: 'acme__widget',
      laneId: 'lane-1',
      title: 'Need decision',
      channel: 'slack',
      ask: { question: 'Ship v2?', options: ['yes', 'no'], defaultOption: 'yes', reason: 'release gate' },
    });
    const blockNotice = inbox.enqueue({
      kind: 'block',
      issue: 13,
      slug: 'acme__widget',
      reason: 'merge conflict',
    });
    const imMessage = inbox.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'slack',
      sender: 'alice',
      externalId: 'msg-1',
      reason: 'Checking in',
    });

    const prompt = buildSupervisorPrompt({
      role: 'Supervisor',
      status: 'idle',
      events: [],
      pending: inbox.pending(),
      transcript: [],
      mode: 'wake',
    });
    assert.match(prompt, /\[slack:alice\]/);
    const blocksSection = prompt.split('Pending blocks and asks:')[1]?.split('Inbound IM messages:')[0] ?? '';
    const imSection = prompt.split('Inbound IM messages:')[1]?.split('Recent session transcript:')[0] ?? '';
    assert.doesNotMatch(blocksSection, /Checking in/);
    assert.match(imSection, /\[slack:alice\] Checking in/);

    const outbox = createRecordingOutbox();
    const harness = fakeBinding(() => fence([{ type: 'hold', reason: 'waiting' }]));
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, outbox: outbox.sink, now: () => 1_700_000_000_000 },
    });

    assert.equal(outbox.entries.size, 3);
    assert.equal(outbox.flushes, 2);
    const askOut = outbox.entries.get(`notice:${askNotice.id}`);
    assert.equal(askOut?.channel, 'slack');
    assert.equal(askOut?.kind, 'ask');
    assert.equal(askOut?.payload.issue, 12);

    const blockOut = outbox.entries.get(`notice:${blockNotice.id}`);
    assert.equal(blockOut?.channel, 'default');
    assert.equal(blockOut?.kind, 'block');
    assert.equal(blockOut?.payload.issue, 13);

    const replyOut = [...outbox.entries.values()].find((entry) => entry.kind === 'reply');
    assert.equal(replyOut?.channel, 'slack');
    assert.deepEqual(replyOut?.payload.messageIds, [imMessage.id]);

    // Second wake with same pending notices emits identical deterministic ids and does not re-deliver resolved IM message
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:2', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, outbox: outbox.sink, now: () => 1_700_000_001_000 },
    });
    assert.equal(outbox.entries.size, 3);
    assert.equal(outbox.flushes, 3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions and runSupervisorChat emit owner reply outbox entries', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-reply-'));
  try {
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await saveState(home, project.slug, emptyState(1));
    const forge = fakeForge([{ number: 12, state: 'open', title: 'Task', body: '', labels: ['rt:ask'] }]);

    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    const askNotice = inbox.enqueue({
      kind: 'ask',
      issue: 12,
      slug: project.slug,
      channel: 'telegram',
      ask: { question: 'Proceed?', options: ['yes', 'no'], defaultOption: 'yes', reason: 'gate' },
    });

    const outbox = createRecordingOutbox();
    await executeSupervisorActions(
      [{ type: 'unblock', issue: 12, slug: project.slug, reply: 'yes', by: 'owner-im' }],
      {
        home,
        now: () => 1_700_000_005_000,
        openForge: async () => forge,
        outbox: outbox.sink,
      },
    );

    const replyEntry = outbox.entries.get(`reply:${askNotice.id}`);
    assert.ok(replyEntry);
    assert.equal(replyEntry.channel, 'telegram');
    assert.equal(replyEntry.kind, 'reply');
    assert.equal(replyEntry.payload.reply, 'yes');
    assert.equal(replyEntry.payload.by, 'owner-im');
    assert.equal(outbox.flushes, 1);

    const harness = fakeBinding(() => 'All lanes are healthy.');
    const chat = await runSupervisorChat({
      home,
      message: 'status?',
      status: 'idle',
      deps: {
        binding: harness.binding,
        outbox: outbox.sink,
        now: () => 1_700_000_010_000,
      },
    });
    const chatEntry = outbox.entries.get(`chat:${chat.sessionId}:${chat.turnCount}`);
    assert.ok(chatEntry);
    assert.equal(chatEntry.kind, 'reply');
    assert.equal(chatEntry.payload.text, 'All lanes are healthy.');
    assert.equal(outbox.flushes, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('outbox enqueue and flush failures are caught and never fail the supervisor turn', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-fail-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    inbox.enqueue({ kind: 'block', issue: 7, slug: 'acme__widget', reason: 'timeout' });

    const notes = [];
    const failingOutbox = {
      enqueue() {
        throw new Error('webhook down');
      },
      async flush() {
        throw new Error('flush failed');
      },
    };
    const harness = fakeBinding(() => fence([{ type: 'advance' }]));
    const wake = await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'idle',
      deps: {
        binding: harness.binding,
        outbox: failingOutbox,
        advance: async () => ({ restart: false }),
        onNote: (line) => { notes.push(line); },
      },
    });

    assert.deepEqual(wake, {});
    assert.ok(notes.some((line) => line.includes('outbox enqueue failed')));
    assert.ok(notes.some((line) => line.includes('outbox flush failed')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('default behavior is unchanged when no outbox sink is configured', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-no-outbox-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    inbox.enqueue({ kind: 'block', issue: 9, slug: 'acme__widget', reason: 'blocked' });

    const harness = fakeBinding(() => fence([{ type: 'hold', reason: 'no outbox' }]));
    const wake = await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding },
    });
    assert.deepEqual(wake, {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('buildSupervisorPrompt formats inbound IM messages separately from Pending blocks and asks', () => {
  const inbox = createInMemorySupervisorInbox({ now: () => 1_700_000_000_000 });
  const msg1 = inbox.enqueue({
    kind: 'message',
    issue: 0,
    channel: 'telegram',
    sender: 'bob',
    reason: 'Any update on the release?',
  });
  const msg2 = inbox.enqueue({
    kind: 'message',
    issue: 42,
    reason: 'Check #42',
  });

  const prompt = buildSupervisorPrompt({
    role: 'Supervisor',
    status: 'idle',
    events: [],
    pending: inbox.pending(),
    transcript: [],
    mode: 'wake',
  });

  const blocksSection = prompt.split('Pending blocks and asks:')[1]?.split('Inbound IM messages:')[0] ?? '';
  const imSection = prompt.split('Inbound IM messages:')[1]?.split('Recent session transcript:')[0] ?? '';
  assert.match(blocksSection, /\(none\)/);
  assert.doesNotMatch(blocksSection, /Any update on the release\?/);
  assert.match(imSection, new RegExp(`${msg1.id} \\[telegram:bob\\] Any update on the release\\?`));
  assert.match(imSection, new RegExp(`${msg2.id} \\[default\\] \\(#42\\) Check #42`));
});

test('deliverSupervisorWake delivers inbound messages once, marks them resolved/applied, and routes replies per channel', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-im-loop-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    let now = 1_700_000_000_000;
    const inbox = openSupervisorInbox(home, { now: () => now });
    const slackMsg = inbox.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'slack',
      sender: 'alice',
      externalId: 's-1',
      reason: 'Status?',
    });
    const telegramMsg = inbox.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'telegram',
      sender: 'bob',
      externalId: 't-1',
      reason: 'Ready to ship?',
    });
    const defaultMsg = inbox.enqueue({
      kind: 'message',
      issue: 0,
      externalId: 'd-1',
      reason: 'Ping',
    });

    const outbox = createRecordingOutbox();
    const harness = fakeBinding(() => 'All lanes healthy and ready.');

    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, outbox: outbox.sink, now: () => now },
    });

    assert.equal(harness.calls.length, 1);
    assert.match(harness.calls[0].prompt, /Inbound IM messages:/);
    assert.match(harness.calls[0].prompt, /\[slack:alice\] Status\?/);
    assert.match(harness.calls[0].prompt, /\[telegram:bob\] Ready to ship\?/);
    assert.match(harness.calls[0].prompt, /\[default\] Ping/);

    const reopened = openSupervisorInbox(home, { now: () => now });
    assert.equal(reopened.pending().length, 0);
    for (const id of [slackMsg.id, telegramMsg.id, defaultMsg.id]) {
      const entry = reopened.get(id);
      assert.equal(entry?.status, 'resolved');
      assert.equal(entry?.resolution?.by, 'supervisor');
      assert.equal(entry?.resolution?.reply, 'All lanes healthy and ready.');
      assert.ok(entry?.appliedAt);
    }

    const replies = [...outbox.entries.values()];
    assert.equal(replies.length, 3);
    assert.deepEqual(replies.map((r) => r.channel).sort(), ['default', 'slack', 'telegram']);
    for (const reply of replies) {
      assert.equal(reply.kind, 'reply');
      assert.equal(reply.payload.text, 'All lanes healthy and ready.');
    }
    assert.deepEqual(replies.find((r) => r.channel === 'slack')?.payload.messageIds, [slackMsg.id]);
    assert.deepEqual(replies.find((r) => r.channel === 'telegram')?.payload.messageIds, [telegramMsg.id]);
    assert.deepEqual(replies.find((r) => r.channel === 'default')?.payload.messageIds, [defaultMsg.id]);

    // Subsequent wake does not re-deliver resolved messages or emit new replies
    now += 5000;
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:2', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, outbox: outbox.sink, now: () => now },
    });
    assert.equal(harness.calls.length, 2);
    assert.doesNotMatch(harness.calls[1].prompt, /Inbound IM messages:/);
    assert.equal(outbox.entries.size, 3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('deliverSupervisorWake leaves inbound messages pending on turn failure and skips outbox reply on empty text', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-im-edge-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    const msg = inbox.enqueue({
      kind: 'message',
      issue: 0,
      channel: 'slack',
      sender: 'alice',
      reason: 'Hello?',
    });

    const failingAdapter = {
      name: 'fake-fail',
      supportsJsonSchema: false,
      async run() {
        throw new Error('unused');
      },
      async runSession(request) {
        return {
          ok: false,
          sessionId: request.sessionId,
          text: '',
          error: 'provider unavailable',
          retryable: true,
          timedOut: false,
          tokens: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
        };
      },
    };
    const outbox = createRecordingOutbox();
    await assert.rejects(
      () => deliverSupervisorWake({
        home,
        events: [{ id: 'tick:1', kind: 'tick', body: {} }],
        status: 'idle',
        deps: { binding: { adapter: failingAdapter, model: 'fake', worktree: home }, outbox: outbox.sink },
      }),
      /provider unavailable/,
    );
    assert.equal(openSupervisorInbox(home).get(msg.id)?.status, 'pending');
    assert.equal(outbox.entries.size, 0);

    // Empty/whitespace response resolves the message without emitting an empty reply
    const emptyHarness = fakeBinding(() => '   ');
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:2', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: emptyHarness.binding, outbox: outbox.sink, now: () => 1_700_000_001_000 },
    });
    assert.equal(openSupervisorInbox(home).get(msg.id)?.status, 'resolved');
    assert.equal(outbox.entries.size, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
