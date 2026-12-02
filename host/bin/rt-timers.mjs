#!/usr/bin/env node
// rt-timers.mjs <root> [nowMs]: fires every due timer of <root> into its event inbox. Stdout: the number of accepted
// events. Stderr: `dropped <n>`, the duplicate firings the inbox dropped (source_event_id already in the inbox).
// The optional nowMs argument is for tests (a fake clock). Production callers omit it and fire at Date.now().
// rt-timers.mjs wait <root> <issue> <unblockAt>: a worker's `wait` decision writes its due timer (waitRelease); the worker exits.
// rt-timers.mjs recurring <root> <issue> <at> <cadenceMs>: the card's recurring timer `cadence:<issue>`; an existing one is kept.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INBOX_PATH } from '../../runtime/lib/event-inbox.mjs';
import { openTimers, waitRelease } from '../../runtime/lib/event-timers.mjs';

const [cmd, ...args] = process.argv.slice(2);
const droppedCount = (root) => (existsSync(join(root, INBOX_PATH))
  ? readFileSync(join(root, INBOX_PATH), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.type === 'dropped').length
  : 0);
if (cmd === 'wait') {
  const [root, issue, unblockAt] = args;
  waitRelease(root, { issue: Number(issue), input: { decision: 'wait', event: 'resume', unblockAt } });
} else if (cmd === 'recurring') {
  const [root, issue, at, cadenceMs] = args;
  const timers = openTimers(root);
  if (!timers.list().some((t) => t.id === `cadence:${issue}`)) {
    timers.recurring({ id: `cadence:${issue}`, at, cadenceMs: Number(cadenceMs), event: { kind: 'heartbeat', issue: Number(issue), payload: { cadence: Number(cadenceMs) } } });
  }
} else {
  if (!cmd) {
    console.error('usage: node host/bin/rt-timers.mjs <root> [nowMs] | wait <root> <issue> <unblockAt> | recurring <root> <issue> <at> <cadenceMs>');
    process.exit(2);
  }
  const now = args[0] !== undefined && args[0] !== '' ? Number(args[0]) : Date.now();
  if (!Number.isFinite(now)) {
    console.error('usage: node host/bin/rt-timers.mjs <root> [nowMs] | wait <root> <issue> <unblockAt> | recurring <root> <issue> <at> <cadenceMs>');
    process.exit(2);
  }
  const before = droppedCount(cmd);
  console.log(openTimers(cmd).fire(now));
  console.error(`dropped ${droppedCount(cmd) - before}`);
}
