/** Persistent supervisor session runner backed by ~/.roundtable/supervisor-session.json. */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

import type { HarnessAdapter, SessionTurnOutcome } from './harness.ts';
import {
  inboxPath,
  openInbox,
  type InboxHandle,
  type InboxResolution,
  type InboxResolutionAction,
  type InboxRow,
} from './inbox.ts';
import type { LaneForge } from './lanes.ts';
import {
  clearSupervisorSession,
  loadSupervisorSession,
  saveSupervisorSession,
  type SupervisorSession,
} from './registry.ts';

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
  inbox?: InboxHandle;
  surfaceInbox?: boolean;
};

export type SupervisorTurnOverrides = {
  write?: boolean;
  timeoutSec?: number;
  model?: string;
  effort?: string;
};

export type SupervisorTurnResult = {
  session: SupervisorSession;
  outcome: SessionTurnOutcome;
  resumed: boolean;
  surfacedIds?: string[];
  resolvedIds?: string[];
};

export type ReplyToItemInput = {
  action?: InboxResolutionAction;
  reply?: string;
  resolvedBy?: InboxResolution['resolvedBy'];
  note?: string;
  forge?: LaneForge;
};

export type ReplyToItemResult = {
  resolved: boolean;
  item?: InboxRow;
  resolution?: InboxResolution;
};

export type ParsedInSessionResolution = {
  id: string;
  action: InboxResolutionAction;
  reply?: string;
};

export type SupervisorSessionRunner = {
  startOrResume(): Promise<{ session: SupervisorSession; resumed: boolean }>;
  sendTurn(prompt: string, overrides?: SupervisorTurnOverrides): Promise<SupervisorTurnResult>;
  stop(): Promise<SupervisorSession | null>;
  getSession(): Promise<SupervisorSession | null>;
  pendingInterventions(): InboxRow[];
  surfacePending(overrides?: SupervisorTurnOverrides): Promise<SupervisorTurnResult | null>;
  replyToItem(id: string, input: ReplyToItemInput): Promise<ReplyToItemResult>;
};

export function formatInboxInterventions(items: InboxRow[]): string {
  if (!items.length) return '';
  const lines = ['Pending lane interventions requiring operator decision:'];
  for (const item of items) {
    const issue = item.body.issue != null ? `#${String(item.body.issue)}` : '(unknown issue)';
    const title = typeof item.body.title === 'string' && item.body.title ? ` (${item.body.title})` : '';
    if (item.kind === 'lane_ask') {
      const options = Array.isArray(item.body.options) ? item.body.options.join(' | ') : '';
      lines.push(
        `- [${item.id}] ASK ${issue}${title}: ${String(item.body.question ?? '')} | options: ${options || String(item.body.defaultOption ?? '')} | default: ${String(item.body.defaultOption ?? 'block')} | timeout: ${String(item.body.timeout ?? '24h')}`,
      );
    } else if (item.kind === 'lane_block') {
      const stage = typeof item.body.stage === 'string' && item.body.stage ? ` stage=${item.body.stage}` : '';
      lines.push(
        `- [${item.id}] BLOCKED ${issue}${title}${stage}: ${String(item.body.reason ?? 'blocked')}`,
      );
    }
  }
  lines.push('Reply with "Resolve <id>: <answer|resume|unblock|block>" to resolve an item and resume/unblock the lane.');
  return lines.join('\n');
}

function actionFromReplyText(reply: string): InboxResolutionAction {
  const normalized = reply.trim().toLowerCase();
  if (normalized === 'resume') return 'resume';
  if (normalized === 'unblock') return 'unblock';
  if (normalized === 'block') return 'block';
  return 'answer';
}

export function parseInSessionResolutions(text: string): ParsedInSessionResolution[] {
  const out: ParsedInSessionResolution[] = [];
  for (const match of text.matchAll(/^Resolve\s+(\S+?)\s*:\s+(.+)$/gim)) {
    const id = match[1].trim();
    const reply = match[2].trim();
    if (!id || !reply) continue;
    out.push({ id, action: actionFromReplyText(reply), reply });
  }
  for (const match of text.matchAll(/<!--\s*rt:resolve\s+(\{[^>]+\})\s*-->/gi)) {
    try {
      const parsed = JSON.parse(match[1]) as { id?: unknown; action?: unknown; reply?: unknown };
      if (typeof parsed.id !== 'string' || !parsed.id) continue;
      const reply = typeof parsed.reply === 'string' ? parsed.reply : undefined;
      const action = typeof parsed.action === 'string'
        ? (parsed.action as InboxResolutionAction)
        : actionFromReplyText(reply ?? 'resume');
      out.push({ id: parsed.id, action, reply });
    } catch {
      // ignore malformed directive
    }
  }
  return out;
}

export function createSupervisorSessionRunner(options: SupervisorSessionOptions): SupervisorSessionRunner {
  const home = options.home ?? homedir();
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  const nowIso = () => new Date(now()).toISOString();
  let inFlight = false;

  function resolveExistingInbox(): InboxHandle | undefined {
    if (options.inbox) return options.inbox;
    if (existsSync(inboxPath(home))) return openInbox(home);
    return undefined;
  }

  function ensureInbox(): InboxHandle {
    return options.inbox ?? openInbox(home);
  }

  async function applyResolutionsFromText(
    inbox: InboxHandle,
    text: string,
    resolvedBy: InboxResolution['resolvedBy'],
  ): Promise<string[]> {
    const resolvedIds: string[] = [];
    for (const directive of parseInSessionResolutions(text)) {
      const item = inbox.row(directive.id);
      if (!item) continue;
      if (inbox.resolve(directive.id, { action: directive.action, reply: directive.reply, resolvedBy })) {
        resolvedIds.push(directive.id);
      }
    }
    return resolvedIds;
  }

  async function startOrResume(): Promise<{ session: SupervisorSession; resumed: boolean }> {
    const existing = await loadSupervisorSession(home);
    if (existing) return { session: existing, resumed: true };
    const created: SupervisorSession = {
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

  async function sendTurnInternal(
    prompt: string,
    overrides?: SupervisorTurnOverrides,
    { skipAutoSurface = false }: { skipAutoSurface?: boolean } = {},
  ): Promise<SupervisorTurnResult> {
    if (inFlight) throw new Error('supervisor session turn already in progress');
    if (!options.adapter.runSession) {
      throw new Error(`harness "${options.adapter.name}" does not support resumable sessions`);
    }
    inFlight = true;
    let current: SupervisorSession | null = null;
    try {
      const inbox = resolveExistingInbox();
      const resolvedIds: string[] = [];
      if (inbox) {
        resolvedIds.push(...await applyResolutionsFromText(inbox, prompt, 'owner'));
      }

      let effectivePrompt = prompt;
      const surfacedIds: string[] = [];
      if (!skipAutoSurface && options.surfaceInbox !== false && inbox) {
        const unresolved = inbox.unresolved();
        if (unresolved.length) {
          surfacedIds.push(...unresolved.map((item) => item.id));
          effectivePrompt = `${formatInboxInterventions(unresolved)}\n\n${prompt}`;
        }
      }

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
        prompt: effectivePrompt,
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
        if (inbox) {
          for (const id of surfacedIds) inbox.markApplied(id);
          if (outcome.text) {
            resolvedIds.push(...await applyResolutionsFromText(inbox, outcome.text, 'owner-proxy'));
          }
        }
      } else {
        session.status = 'error';
        session.lastError = outcome.error ?? 'supervisor turn failed';
      }
      await saveSupervisorSession(home, session);
      return {
        session: { ...session },
        outcome,
        resumed,
        ...(surfacedIds.length ? { surfacedIds } : {}),
        ...(resolvedIds.length ? { resolvedIds } : {}),
      };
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
  }

  return {
    startOrResume,

    sendTurn(prompt, overrides) {
      return sendTurnInternal(prompt, overrides);
    },

    pendingInterventions() {
      const inbox = resolveExistingInbox();
      return inbox ? inbox.unresolved() : [];
    },

    async surfacePending(overrides) {
      const inbox = resolveExistingInbox();
      if (!inbox) return null;
      const unresolved = inbox.unresolved();
      if (!unresolved.length) return null;
      const prompt = formatInboxInterventions(unresolved);
      const result = await sendTurnInternal(prompt, overrides, { skipAutoSurface: true });
      if (result.outcome.ok) {
        for (const item of unresolved) inbox.markApplied(item.id);
        result.surfacedIds = unresolved.map((item) => item.id);
      }
      return result;
    },

    async replyToItem(id, input) {
      const inbox = ensureInbox();
      const item = inbox.row(id);
      if (!item) return { resolved: false };
      const action: InboxResolutionAction = input.action ?? (
        item.kind === 'lane_block'
          ? 'resume'
          : (input.reply?.trim().toLowerCase() === 'block' ? 'block' : 'answer')
      );
      const resolution: InboxResolution = {
        action,
        reply: input.reply,
        resolvedBy: input.resolvedBy ?? 'owner',
        note: input.note,
      };
      const resolved = inbox.resolve(id, resolution);
      if (resolved && input.forge) {
        const issueNum = Number(item.body.issue);
        const issues = await input.forge.listIssues();
        const issue = issues.find((row) => row.number === issueNum);
        if (issue && issue.state === 'open') {
          if (action === 'block' || (item.kind === 'lane_ask' && input.reply?.trim().toLowerCase() === 'block')) {
            if (!issue.labels.includes('rt:blocked')) await input.forge.addLabels(issueNum, ['rt:blocked']);
            const toRemove = ['rt:ask', 'rt:go', 'rt:wip'].filter((l) => issue.labels.includes(l));
            if (toRemove.length) await input.forge.removeLabels(issueNum, toRemove);
          } else {
            const toRemove = ['rt:blocked', 'rt:ask'].filter((l) => issue.labels.includes(l));
            if (toRemove.length) await input.forge.removeLabels(issueNum, toRemove);
            if (!issue.labels.includes('rt:go')) await input.forge.addLabels(issueNum, ['rt:go']);
          }
        }
        inbox.markResumed(id);
      }
      return { resolved, item, resolution };
    },

    async stop() {
      const existing = await loadSupervisorSession(home);
      if (!existing) return null;
      const stopped: SupervisorSession = { ...existing, status: 'stopped' };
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
