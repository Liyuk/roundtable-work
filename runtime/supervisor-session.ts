/** Persistent supervisor session runner backed by ~/.roundtable/supervisor-session.json. */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';

import type { HarnessAdapter, SessionTurnOutcome } from './harness.ts';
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
};

export type SupervisorSessionRunner = {
  startOrResume(): Promise<{ session: SupervisorSession; resumed: boolean }>;
  sendTurn(prompt: string, overrides?: SupervisorTurnOverrides): Promise<SupervisorTurnResult>;
  stop(): Promise<SupervisorSession | null>;
  getSession(): Promise<SupervisorSession | null>;
};

export function createSupervisorSessionRunner(options: SupervisorSessionOptions): SupervisorSessionRunner {
  const home = options.home ?? homedir();
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  const nowIso = () => new Date(now()).toISOString();
  let inFlight = false;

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

  return {
    startOrResume,

    async sendTurn(prompt, overrides) {
      if (inFlight) throw new Error('supervisor session turn already in progress');
      if (!options.adapter.runSession) {
        throw new Error(`harness "${options.adapter.name}" does not support resumable sessions`);
      }
      inFlight = true;
      let current: SupervisorSession | null = null;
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
