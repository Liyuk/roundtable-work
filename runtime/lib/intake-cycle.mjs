// Daemon-cycle intake polling: off unless a source is configured and `cadenceMs` in intake-sources.config.json is above 0.
import { loadCadenceMs, loadConfig } from './intake-sources.mjs';
import { schedulePoll } from './intake-triggers.mjs';

export function intakePollDue({ root, lastPollAt, now, cadenceMs }) {
  if (!cadenceMs || loadConfig(root).length === 0) return false;
  return lastPollAt === undefined || now - lastPollAt >= cadenceMs;
}

// Polls at most once per cadence interval; returns the time of the last poll (unchanged when no poll ran).
export async function intakeCycle({ root, lastPollAt, now }) {
  const cadenceMs = loadCadenceMs(root);
  if (!intakePollDue({ root, lastPollAt, now, cadenceMs })) return lastPollAt;
  await schedulePoll(root, { since: lastPollAt && new Date(lastPollAt).toISOString(), receivedAt: now });
  return now;
}
