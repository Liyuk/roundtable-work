/**
 * Supervisor session inbox and persistent supervisor session runner.
 * - Inbox (`inbox.jsonl`): surfaces lane blocks and asks for in-session owner/proxy unblock.
 * - Session runner (`supervisor-session.json`): resumable harness turn runner.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Ask } from './ask.ts';
import type { HarnessAdapter, SessionTurnOutcome } from './harness.ts';
import { readJsonlJournal } from './inbox.ts';
import type { LaneForge } from './lanes.ts';
import {
  clearSupervisorSession,
  dataRoot,
  loadSupervisorSession,
  saveSupervisorSession,
  type SupervisorSession as SupervisorSessionRecord,
} from './registry.ts';

export type InboxEntryKind = 'block' | 'ask';
export type InboxEntryStatus = 'pending' | 'resolved';
export type ResponderRole = 'owner' | 'owner-proxy' | 'timeout' | 'github';

export type SupervisorInboxResolution = {
  by: ResponderRole | string;
  reply: string;
  action: 'resume' | 'block';
  resolvedAt: string;
};

export type SupervisorInboxEntry = {
  id: string;
  kind: InboxEntryKind;
  status: InboxEntryStatus;
  issue: number;
  slug?: string;
  laneId?: string;
  title?: string;
  reason?: string;
  ask?: Ask;
  createdAt: string;
  resolution?: SupervisorInboxResolution;
  appliedAt?: string;
};

export type EnqueueInput = {
  kind: InboxEntryKind;
  issue: number;
  slug?: string;
  laneId?: string;
  title?: string;
  reason?: string;
  ask?: Ask;
  createdAt?: string;
};

export type InboxFilter = {
  status?: InboxEntryStatus;
  kind?: InboxEntryKind;
  issue?: number;
  slug?: string;
  unappliedOnly?: boolean;
};

export type ReplyTarget = string | { id?: string; issue?: number; slug?: string };

export type ReplyInput = {
  reply: string;
  by?: ResponderRole | string;
  action?: 'resume' | 'block';
  resolvedAt?: string;
};

export type SupervisorSession = {
  path: string | null;
  enqueue(input: EnqueueInput): SupervisorInboxEntry;
  list(filter?: InboxFilter): SupervisorInboxEntry[];
  pending(slug?: string): SupervisorInboxEntry[];
  hasPending(issue: number, slug?: string): boolean;
  get(id: string): SupervisorInboxEntry | undefined;
  reply(target: ReplyTarget, input: ReplyInput): SupervisorInboxEntry | null;
  markApplied(id: string, appliedAt?: string): boolean;
};

type JournalLine =
  | { type: 'enqueue'; entry: SupervisorInboxEntry }
  | { type: 'resolve'; id: string; resolution: SupervisorInboxResolution }
  | { type: 'applied'; id: string; appliedAt: string };

export function supervisorInboxPath(home: string): string {
  return join(dataRoot(home), 'supervisor-session', 'inbox.jsonl');
}

function cloneEntry(entry: SupervisorInboxEntry): SupervisorInboxEntry {
  return {
    ...entry,
    ask: entry.ask ? { ...entry.ask, options: [...entry.ask.options] } : undefined,
    resolution: entry.resolution ? { ...entry.resolution } : undefined,
  };
}

function matchesSlug(entrySlug: string | undefined, filterSlug: string | undefined): boolean {
  if (!filterSlug || !entrySlug) return true;
  return entrySlug === filterSlug;
}

function parseJournalLine(slice: Buffer): JournalLine {
  const line = JSON.parse(slice.toString('utf8')) as JournalLine;
  if (line.type !== 'enqueue' && line.type !== 'resolve' && line.type !== 'applied') {
    throw new TypeError(`unknown supervisor-session record type: ${(line as { type?: string }).type}`);
  }
  return line;
}

function createSessionStore(
  file: string | null,
  initialLines: JournalLine[],
  nowMs: () => number,
): SupervisorSession {
  const entries = new Map<string, SupervisorInboxEntry>();
  const order: string[] = [];
  let seq = 0;

  const applyRecord = (line: JournalLine) => {
    if (line.type === 'enqueue') {
      if (!entries.has(line.entry.id)) order.push(line.entry.id);
      entries.set(line.entry.id, cloneEntry(line.entry));
      const tail = Number(line.entry.id.split(':').pop());
      seq = Math.max(seq + 1, Number.isInteger(tail) ? tail : 0);
      return;
    }
    const existing = entries.get(line.id);
    if (!existing) return;
    if (line.type === 'resolve') {
      existing.status = 'resolved';
      existing.resolution = { ...line.resolution };
      return;
    }
    if (line.type === 'applied') {
      existing.appliedAt = line.appliedAt;
    }
  };

  for (const line of initialLines) applyRecord(line);

  const appendRecord = (record: JournalLine) => {
    applyRecord(record);
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
      closeSync(fd);
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  };

  const list = (filter: InboxFilter = {}): SupervisorInboxEntry[] => {
    const out: SupervisorInboxEntry[] = [];
    for (const id of order) {
      const entry = entries.get(id);
      if (!entry) continue;
      if (filter.status && entry.status !== filter.status) continue;
      if (filter.kind && entry.kind !== filter.kind) continue;
      if (filter.issue != null && entry.issue !== filter.issue) continue;
      if (!matchesSlug(entry.slug, filter.slug)) continue;
      if (filter.unappliedOnly && entry.appliedAt) continue;
      out.push(cloneEntry(entry));
    }
    return out;
  };

  const findTarget = (target: ReplyTarget): SupervisorInboxEntry | undefined => {
    if (typeof target === 'string') {
      const hit = entries.get(target);
      return hit?.status === 'pending' ? hit : undefined;
    }
    if (target.id) {
      const hit = entries.get(target.id);
      return hit?.status === 'pending' ? hit : undefined;
    }
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const hit = entries.get(order[i]);
      if (!hit || hit.status !== 'pending') continue;
      if (target.issue != null && hit.issue !== target.issue) continue;
      if (!matchesSlug(hit.slug, target.slug)) continue;
      return hit;
    }
    return undefined;
  };

  return {
    path: file,

    enqueue(input) {
      const existing = list({ status: 'pending', kind: input.kind, issue: input.issue, slug: input.slug })[0];
      if (existing) return existing;
      const at = input.createdAt ?? new Date(nowMs()).toISOString();
      const nextSeq = seq + 1;
      const id = `${input.kind}:${input.slug ?? 'default'}:${input.issue}:${nextSeq}`;
      const entry: SupervisorInboxEntry = {
        id,
        kind: input.kind,
        status: 'pending',
        issue: input.issue,
        ...(input.slug ? { slug: input.slug } : {}),
        ...(input.laneId ? { laneId: input.laneId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.ask ? { ask: { ...input.ask, options: [...input.ask.options] } } : {}),
        createdAt: at,
      };
      appendRecord({ type: 'enqueue', entry });
      return cloneEntry(entry);
    },

    list,

    pending(slug) {
      return list({ status: 'pending', slug });
    },

    hasPending(issue, slug) {
      return list({ status: 'pending', issue, slug }).length > 0;
    },

    get(id) {
      const hit = entries.get(id);
      return hit ? cloneEntry(hit) : undefined;
    },

    reply(target, input) {
      const hit = findTarget(target);
      if (!hit) return null;
      const normalized = input.reply.trim().toLowerCase();
      const action: 'resume' | 'block' =
        input.action ?? (hit.kind === 'ask' && normalized === 'block' ? 'block' : 'resume');
      const resolution: SupervisorInboxResolution = {
        by: input.by ?? 'owner',
        reply: input.reply,
        action,
        resolvedAt: input.resolvedAt ?? new Date(nowMs()).toISOString(),
      };
      appendRecord({ type: 'resolve', id: hit.id, resolution });
      return cloneEntry(entries.get(hit.id)!);
    },

    markApplied(id, appliedAt) {
      const hit = entries.get(id);
      if (!hit || hit.appliedAt) return false;
      appendRecord({ type: 'applied', id, appliedAt: appliedAt ?? new Date(nowMs()).toISOString() });
      return true;
    },
  };
}

/** Open the persistent supervisor session inbox under `<home>/.roundtable/supervisor-session/inbox.jsonl`. */
export function openSupervisorSession(
  home: string,
  options: { now?: () => number } = {},
): SupervisorSession {
  const file = supervisorInboxPath(home);
  const lines = readJsonlJournal(file, parseJournalLine);
  return createSessionStore(file, lines, options.now ?? Date.now);
}

/** Create an in-memory supervisor session inbox for tests or ephemeral cycles. */
export function createInMemorySupervisorSession(
  options: { now?: () => number } = {},
): SupervisorSession {
  return createSessionStore(null, [], options.now ?? Date.now);
}

/** Apply resolved-but-unapplied inbox replies to forge state, clearing mirrored block/ask labels and re-queuing. */
export async function applySessionResolutions(input: {
  session: SupervisorSession;
  forge: LaneForge;
  slug?: string;
  mirrorLabels?: boolean;
  now?: number;
}): Promise<{ resumed: number[]; blocked: number[] }> {
  const pendingApply = input.session.list({
    status: 'resolved',
    unappliedOnly: true,
    slug: input.slug,
  });
  const resumed: number[] = [];
  const blocked: number[] = [];
  if (!pendingApply.length) return { resumed, blocked };

  const mirrorLabels = input.mirrorLabels ?? true;
  const issues = await input.forge.listIssues();
  const appliedAt = new Date(input.now ?? Date.now()).toISOString();

  for (const entry of pendingApply) {
    const issue = issues.find((row) => row.number === entry.issue);
    if (!issue || issue.state !== 'open') {
      input.session.markApplied(entry.id, appliedAt);
      continue;
    }
    const action = entry.resolution?.action ?? 'resume';
    if (action === 'block') {
      const toRemove = ['rt:ask', 'rt:wip', 'rt:go'].filter((label) => issue.labels.includes(label));
      if (toRemove.length) {
        await input.forge.removeLabels(issue.number, toRemove);
        issue.labels = issue.labels.filter((label) => !toRemove.includes(label));
      }
      if (mirrorLabels && !issue.labels.includes('rt:blocked')) {
        await input.forge.addLabels(issue.number, ['rt:blocked']);
        issue.labels = [...issue.labels, 'rt:blocked'];
      }
      blocked.push(issue.number);
    } else {
      const toRemove = ['rt:blocked', 'rt:ask'].filter((label) => issue.labels.includes(label));
      if (toRemove.length) {
        await input.forge.removeLabels(issue.number, toRemove);
        issue.labels = issue.labels.filter((label) => !toRemove.includes(label));
      }
      if (!issue.labels.includes('rt:go')) {
        await input.forge.addLabels(issue.number, ['rt:go']);
        issue.labels = [...issue.labels, 'rt:go'];
      }
      resumed.push(issue.number);
    }
    input.session.markApplied(entry.id, appliedAt);
  }

  return { resumed, blocked };
}

/** Reply to a pending block or ask in-session and immediately clear mirrored state if a forge is provided. */
export async function unblockInSession(input: {
  session: SupervisorSession;
  target: ReplyTarget;
  reply: string;
  by?: ResponderRole | string;
  action?: 'resume' | 'block';
  forge?: LaneForge;
  slug?: string;
  mirrorLabels?: boolean;
  now?: number;
}): Promise<{ entry: SupervisorInboxEntry | null; applied: boolean }> {
  const entry = input.session.reply(input.target, {
    reply: input.reply,
    by: input.by ?? 'owner',
    action: input.action,
    resolvedAt: input.now != null ? new Date(input.now).toISOString() : undefined,
  });
  if (!entry) return { entry: null, applied: false };
  if (!input.forge) return { entry, applied: false };
  await applySessionResolutions({
    session: input.session,
    forge: input.forge,
    slug: input.slug,
    mirrorLabels: input.mirrorLabels,
    now: input.now,
  });
  return { entry: input.session.get(entry.id) ?? entry, applied: true };
}

export type SupervisorSessionOptions = {
  home?: string;
  adapter: HarnessAdapter;
  worktree: string;
  model: string;
  effort?: string;
  write?: boolean;
  timeoutSec?: number;
  now?: () => number;
  newId?: () => string;
};

export type SupervisorTurnOverrides = {
  write?: boolean;
  timeoutSec?: number;
  model?: string;
  effort?: string;
};

export type SupervisorTurnResult = {
  session: SupervisorSessionRecord;
  outcome: SessionTurnOutcome;
  resumed: boolean;
};

export type SupervisorSessionRunner = {
  startOrResume(): Promise<{ session: SupervisorSessionRecord; resumed: boolean }>;
  sendTurn(prompt: string, overrides?: SupervisorTurnOverrides): Promise<SupervisorTurnResult>;
  stop(): Promise<SupervisorSessionRecord | null>;
  getSession(): Promise<SupervisorSessionRecord | null>;
};

export function createSupervisorSessionRunner(options: SupervisorSessionOptions): SupervisorSessionRunner {
  const home = options.home ?? homedir();
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  const nowIso = () => new Date(now()).toISOString();
  let inFlight = false;

  async function startOrResume(): Promise<{ session: SupervisorSessionRecord; resumed: boolean }> {
    const existing = await loadSupervisorSession(home);
    if (existing) return { session: existing, resumed: true };
    const created: SupervisorSessionRecord = {
      sessionId: newId(),
      lastTurnAt: null,
      status: 'idle',
      createdAt: nowIso(),
      turnCount: 0,
      harness: options.adapter.name,
      model: options.model,
      lastError: null,
    };
    await saveSupervisorSession(home, created);
    return { session: created, resumed: false };
  }

  return {
    startOrResume,

    async sendTurn(prompt, overrides) {
      if (inFlight) throw new Error('supervisor session turn already in progress');
      if (!options.adapter.runSession) {
        throw new Error(`harness "${options.adapter.name}" does not support resumable sessions`);
      }
      inFlight = true;
      let current: SupervisorSessionRecord | null = null;
      try {
        const { session, resumed } = await startOrResume();
        current = session;
        const shouldResume = session.turnCount > 0;
        const model = overrides?.model ?? options.model;
        session.status = 'running';
        session.harness = options.adapter.name;
        session.model = model;
        await saveSupervisorSession(home, session);

        const outcome = await options.adapter.runSession({
          sessionId: session.sessionId,
          resume: shouldResume,
          prompt,
          worktree: options.worktree,
          write: overrides?.write ?? options.write ?? true,
          model,
          effort: overrides?.effort ?? options.effort,
          timeoutSec: overrides?.timeoutSec ?? options.timeoutSec ?? 300,
          role: 'supervisor',
        });

        session.lastTurnAt = nowIso();
        if (outcome.sessionId) session.sessionId = outcome.sessionId;
        if (outcome.ok) {
          session.status = 'idle';
          session.turnCount += 1;
          session.lastError = null;
        } else {
          session.status = 'error';
          session.lastError = outcome.error ?? 'supervisor turn failed';
        }
        await saveSupervisorSession(home, session);
        return { session: { ...session }, outcome, resumed };
      } catch (err) {
        if (current) {
          current.status = 'error';
          current.lastTurnAt = nowIso();
          current.lastError = err instanceof Error ? err.message : String(err);
          await saveSupervisorSession(home, current).catch(() => undefined);
        }
        throw err;
      } finally {
        inFlight = false;
      }
    },

    async stop() {
      const existing = await loadSupervisorSession(home);
      if (!existing) return null;
      const stopped: SupervisorSessionRecord = { ...existing, status: 'stopped' };
      await saveSupervisorSession(home, stopped);
      return stopped;
    },

    getSession() {
      return loadSupervisorSession(home);
    },
  };
}

export async function runSupervisorTurn(
  options: SupervisorSessionOptions & { prompt: string },
): Promise<SupervisorTurnResult> {
  const runner = createSupervisorSessionRunner(options);
  return runner.sendTurn(options.prompt);
}

export async function resetSupervisorSession(home = homedir()): Promise<void> {
  await clearSupervisorSession(home);
}
