#!/usr/bin/env node
// rt-chief-event.mjs open <root> <id> <nextAt> <summary> [detail] | follow <root> <id> <nextAt> | close <root> <id> [summary]
// Chief event memory (runtime/lib/chief-event-memory.mjs). The store is RT_ROLE_MEMORY_DIR, else <root>/state (as rt-role-memory.mjs).
// Due follow-ups fire through rt-timers.mjs and reach state/inbox-unmatched.tsv for the Chief.
import { join } from 'node:path';
import { openMemoryStore } from '../../runtime/lib/memory-store.mjs';
import { openTimers } from '../../runtime/lib/event-timers.mjs';
import { closeEvent, followUp, openEvent } from '../../runtime/lib/chief-event-memory.mjs';

const [cmd, root, id, ...rest] = process.argv.slice(2);
if (!['open', 'follow', 'close'].includes(cmd) || !root || !id) {
  console.error('usage: rt-chief-event.mjs open <root> <id> <nextAt> <summary> [detail] | follow <root> <id> <nextAt> | close <root> <id> [summary]');
  process.exit(2);
}
const store = openMemoryStore({ dir: process.env.RT_ROLE_MEMORY_DIR || join(root, 'state') });
const timers = openTimers(root);
if (cmd === 'open') openEvent({ store, timers, id, nextAt: rest[0], summary: rest[1], detail: rest[2] });
else if (cmd === 'follow') console.log(String(followUp({ store, timers, id, nextAt: rest[0] })));
else closeEvent({ store, timers, id, summary: rest[0] });
