// Chief event memory: an open event keeps a next follow-up time as a one-shot event timer `event:<id>` (event-timers.mjs).
// When it fires, the inbox receives a heartbeat with payload { event, followUp: true }, which rt-inbox lists for the Chief.
// Closing compacts the row to its one-line summary (the detail is dropped) and cancels the timer, so it is never followed up again.
// Rows live in the role-memory store under layer 'event'; role-memory preload carries them as `EV open|closed` lines.

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 120);
const timerOf = (id, nextAt) => ({ id: `event:${id}`, at: nextAt, event: { kind: 'heartbeat', issue: null, payload: { event: id, followUp: true } } });

export function openEvent({ store, timers, role = 'chief', id, summary, detail, nextAt }) {
  store.save({ layer: 'event', role, id, status: 'open', summary: oneLine(summary), detail, nextAt });
  timers.once(timerOf(id, nextAt));
}

// Re-arms the follow-up of an open event; a closed event is never followed up again.
export function followUp({ store, timers, id, nextAt }) {
  if (store.get(id).status !== 'open') return false;
  store.update(id, { nextAt });
  timers.once(timerOf(id, nextAt));
  return true;
}

export function closeEvent({ store, timers, id, summary = store.get(id).summary }) {
  const { role } = store.get(id);
  timers.cancel(`event:${id}`);
  store.save({ layer: 'event', role, id, status: 'closed', summary: oneLine(summary) });
}
