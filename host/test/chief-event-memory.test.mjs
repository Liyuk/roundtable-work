// Chief event memory (#573): open events keep a follow-up time (a one-shot event timer), closing compacts them to one line
// and cancels the follow-up, and the chief preload carries open events plus closed summaries. Fake clock, temp dirs, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryStore } from '../../runtime/lib/memory-store.mjs';
import { preload } from '../../runtime/lib/role-memory.mjs';
import { openTimers } from '../../runtime/lib/event-timers.mjs';
import { openInbox } from '../../runtime/lib/event-inbox.mjs';
import { closeEvent, followUp, openEvent } from '../../runtime/lib/chief-event-memory.mjs';

const T0 = '2020-01-01T00:00:00Z';
const T1 = '2020-01-01T01:00:00Z';
const ms = (iso) => Date.parse(iso);

function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'rt-chief-mem-'));
  try { fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
const handles = (root) => ({ store: openMemoryStore({ dir: join(root, 'state') }), timers: openTimers(root) });
const followUps = (root) => openInbox(root).events().filter((e) => e.payload.followUp).map((e) => e.payload.event);

test('an open event is followed up when due, and not before (fake clock)', () => withRoot((root) => {
  const { store, timers } = handles(root);
  openEvent({ store, timers, id: 'pr-7', summary: 'Watch PR 7 CI', nextAt: T1 });
  openEvent({ store, timers, id: 'pr-8', summary: 'Watch PR 8 CI', nextAt: T0 });
  assert.equal(openTimers(root).fire(ms(T0)), 1);
  assert.deepEqual(followUps(root), ['pr-8']);
  assert.equal(openTimers(root).fire(ms(T1) - 1), 0);
  assert.equal(openTimers(root).fire(ms(T1)), 1);
  assert.deepEqual(followUps(root), ['pr-8', 'pr-7']);
}));

test('a follow-up is re-armed for a later time and fires again only then', () => withRoot((root) => {
  const { store, timers } = handles(root);
  openEvent({ store, timers, id: 'pr-7', summary: 'Watch PR 7 CI', nextAt: T0 });
  openTimers(root).fire(ms(T0));
  followUp({ store, timers, id: 'pr-7', nextAt: T1 });
  assert.equal(openTimers(root).fire(ms(T1) - 1), 0);
  assert.equal(openTimers(root).fire(ms(T1)), 1);
  assert.equal(store.get('pr-7').nextAt, T1);
}));

test('closing an event compacts it to a one-line summary and it is never followed up again', () => withRoot((root) => {
  const { store, timers } = handles(root);
  openEvent({ store, timers, id: 'pr-7', summary: 'Watch PR 7 CI\nline two', detail: 'full history of PR 7', nextAt: T0 });
  closeEvent({ store, timers, id: 'pr-7', summary: 'PR 7 merged' });
  assert.deepEqual(store.get('pr-7'), { layer: 'event', role: 'chief', id: 'pr-7', status: 'closed', summary: 'PR 7 merged' });
  assert.equal(openTimers(root).fire(ms(T0) + 10 * 3600e3), 0);
  assert.deepEqual(followUps(root), []);
  followUp({ store, timers, id: 'pr-7', nextAt: T1 });
  assert.equal(openTimers(root).fire(ms(T1)), 0);
  assert.deepEqual(followUps(root), []);
}));

test('the chief preload carries open events and closed summaries, not the full closed record', () => withRoot((root) => {
  const { store, timers } = handles(root);
  openEvent({ store, timers, id: 'pr-7', summary: 'Watch PR 7 CI', nextAt: T1 });
  openEvent({ store, timers, id: 'pr-9', summary: 'Watch PR 9 CI', detail: 'SECRET-FULL-RECORD', nextAt: T1 });
  closeEvent({ store, timers, id: 'pr-9', summary: 'PR 9 closed as duplicate' });
  const memory = preload({ store, role: 'chief' });
  assert.equal(memory, [
    `EV open pr-7 next ${T1}: Watch PR 7 CI`,
    'EV closed pr-9: PR 9 closed as duplicate',
  ].join('\n'));
  assert.ok(!memory.includes('SECRET-FULL-RECORD'));
}));

test('event memory and timers survive a host restart from disk', () => withRoot((root) => {
  const { store, timers } = handles(root);
  openEvent({ store, timers, id: 'pr-7', summary: 'Watch PR 7 CI', detail: 'full', nextAt: T1 });
  closeEvent({ store, timers, id: 'pr-7', summary: 'PR 7 merged' });
  openEvent({ store, timers, id: 'pr-8', summary: 'Watch PR 8 CI', nextAt: T1 });
  const before = preload({ store, role: 'chief' });
  const reopened = handles(root);
  assert.equal(preload({ store: reopened.store, role: 'chief' }), before);
  assert.deepEqual(reopened.store.get('pr-7'), { layer: 'event', role: 'chief', id: 'pr-7', status: 'closed', summary: 'PR 7 merged' });
  assert.deepEqual(openTimers(root).list().map((t) => t.id), ['event:pr-8']);
}));

// Host CLI: the chief opens, follows and closes events from its shell; due follow-ups fire through rt-timers.mjs.
const { spawnSync } = await import('node:child_process');
const { dirname } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const run = (script, ...args) => spawnSync(process.execPath, [join(bin, script), ...args], { encoding: 'utf8' });

test('host CLI: open, fire through rt-timers, then close; the closed event is not followed up', () => withRoot((root) => {
  assert.equal(run('rt-chief-event.mjs', 'open', root, 'pr-7', T1, 'Watch PR 7 CI', 'full history').status, 0);
  assert.equal(run('rt-timers.mjs', root, String(ms(T1) - 1)).stdout, '0\n');
  assert.equal(run('rt-timers.mjs', root, String(ms(T1))).stdout, '1\n');
  assert.deepEqual(followUps(root), ['pr-7']);
  assert.equal(run('rt-chief-event.mjs', 'follow', root, 'pr-7', T1).stdout, 'true\n');
  assert.equal(run('rt-chief-event.mjs', 'close', root, 'pr-7', 'PR 7 merged').status, 0);
  assert.equal(run('rt-chief-event.mjs', 'open', root, 'pr-8', T1, 'Watch PR 8 CI').status, 0);
  assert.equal(run('rt-chief-event.mjs', 'close', root, 'pr-8').status, 0);
  assert.equal(run('rt-timers.mjs', root, String(ms(T1) + 3600e3)).stdout, '0\n');
  assert.deepEqual(handles(root).store.get('pr-8'), { layer: 'event', role: 'chief', id: 'pr-8', status: 'closed', summary: 'Watch PR 8 CI' });
}));
