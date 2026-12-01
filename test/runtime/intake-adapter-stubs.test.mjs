import test from 'node:test';
import assert from 'node:assert/strict';
import xAdapter from '../../runtime/lib/intake-adapters/x.mjs';
import discordAdapter from '../../runtime/lib/intake-adapters/discord.mjs';

// No network in these tests: any fetch call fails the test instead of reaching the internet.
const realFetch = globalThis.fetch;
test.beforeEach(() => {
  globalThis.fetch = () => { throw new Error('network used in a stub test'); };
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const X_FIXTURE = {
  id: '1900000000000000001',
  text: 'roundtable intake from X',
  created_at: '2026-01-05T00:00:00Z',
  author: { username: 'carol', email: 'carol@example.test', token: 'secret' },
};

const DISCORD_FIXTURE = [
  {
    id: '2000000000000000002',
    guild_id: '3000000000000000003',
    channel_id: '4000000000000000004',
    content: 'roundtable intake from discord',
    timestamp: '2026-01-06T00:00:00Z',
    author: { username: 'dave', id: '5', email: 'dave@example.test', token: 'secret' },
  },
];

test('x and discord stubs return no reports from poll when no credentials are present', async () => {
  assert.deepEqual(await xAdapter.poll('2026-01-01T00:00:00Z'), []);
  assert.deepEqual(await discordAdapter.poll(), []);
});

test('x parse yields normalized raw reports and drops private fields', () => {
  assert.deepEqual(xAdapter.parse(X_FIXTURE), [
    {
      url: 'https://x.com/carol/status/1900000000000000001',
      author: 'carol',
      text: 'roundtable intake from X',
      time: '2026-01-05T00:00:00Z',
      source_event_id: 'x-post:1900000000000000001',
    },
  ]);
});

test('discord parse accepts an array payload and drops private fields', () => {
  assert.deepEqual(discordAdapter.parse(DISCORD_FIXTURE), [
    {
      url: 'https://discord.com/channels/3000000000000000003/4000000000000000004/2000000000000000002',
      author: 'dave',
      text: 'roundtable intake from discord',
      time: '2026-01-06T00:00:00Z',
      source_event_id: 'discord-msg:2000000000000000002',
    },
  ]);
});
