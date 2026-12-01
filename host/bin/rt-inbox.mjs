#!/usr/bin/env node
// rt-inbox.mjs <root> [issue...]: prints JSON {routed, unmatched} for the pending inbox events of the drained kinds.
// Each issue number given is a line; matchEvents routes an event to the line of its issue, else it is unmatched.
// Read-only: the caller writes the acks.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACKED_PATH, matchEvents, openInbox } from '../../runtime/lib/event-inbox.mjs';

const DRAINED = ['owner_comment', 'ci', 'intake', 'heartbeat', 'webhook'];
const [root, ...issues] = process.argv.slice(2);
const acked = new Set(existsSync(join(root, ACKED_PATH)) ? readFileSync(join(root, ACKED_PATH), 'utf8').split('\n').filter(Boolean) : []);
const pending = openInbox(root).events().filter((e) => DRAINED.includes(e.kind) && !acked.has(e.source_event_id));
console.log(JSON.stringify(matchEvents(pending, new Map(issues.map((n) => [Number(n), Number(n)])))));
