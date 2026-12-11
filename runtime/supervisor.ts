/** Liveness, crash-restart/rollback, and pin-upgrade wrapper around the persistent supervisor session. */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { openInbox, type InboxRow } from './inbox.ts';
import {
  startInboundWebhookServer,
  type InboundWebhookServer,
  type InboundWebhookServerOptions,
} from './inbox-ingest.ts';
import { displayStage, runProjectCycle, type LaneForge } from './lanes.ts';
import { createDefaultOutboxSink, type WebhookFetch } from './outbox.ts';
import { loadProjectConfig } from './project-config.ts';
import {
  appendProjectLog,
  assertSafeSupervisorName,
  dataRoot,
  DEFAULT_SUPERVISOR,
  groupProjectsBySupervisor,
  loadRegistry,
  loadState,
  loadSupervisorSession,
  projectDir,
  projectsForSupervisor,
  readPendingPin,
  saveState,
  type ProjectRecord,
  type ProjectState,
} from './registry.ts';
import { oneLine } from './redact.ts';
import {
  collectSupervisorSnapshot,
  deliverSupervisorWake,
  evaluateLaneStall,
  loadSupervisorBinding,
  readLaneStages,
  resolveStallMs,
  runSupervisorChat,
  type OutboxSink,
  type SupervisorBinding,
} from './supervisor-control.ts';
import {
  activateInstalledPin,
  candidateInstallDir,
  defaultReleasesRoot,
  extractPinFromGitArchive,
  pinInstallIsCurrent,
  readActiveSha,
  releasesRootForEntry,
  resetSupervisedStarts,
  resolvePinnedSha,
  runPinRollback,
  recordSupervisedStart,
  supervisedStartLimitExceeded,
  UPGRADE_RESTART_EXIT,
  type UpgradeForge,
} from './upgrade.ts';
import type { ProcessSpawn } from './types.ts';

export type SupervisorEvent = InboxRow;

export type SupervisorWakeResult = {
  restart?: boolean;
  upgradeSha?: string;
  upgradeCheckout?: string;
};

export type SupervisorSession = {
  ensureAlive(): Promise<void>;
  deliver(events: SupervisorEvent[]): Promise<SupervisorWakeResult | void>;
};

export function formatProjectStatus(
  record: Pick<ProjectRecord, 'owner' | 'repo'>,
  state: ProjectState,
  options: { stalledByLaneId?: Map<string, number> } = {},
): string {
  const lines = [`${record.owner}/${record.repo}`];
  for (const lane of state.lanes) {
    if (lane.issue == null) {
      lines.push(`lane ${lane.id}  idle`);
      continue;
    }
    const parts = [
      `lane ${lane.id}`,
      `#${lane.issue}`,
      lane.title || '(untitled)',
      displayStage(lane),
      lane.startedAt ?? '',
      lane.lastLog,
    ];
    const stalledMs = options.stalledByLaneId?.get(lane.id);
    if (stalledMs != null) {
      parts.push(`stalled (${Math.floor(stalledMs / 60_000)}m)`);
    }
    lines.push(parts.join('  '));
  }
  if (state.pauseReason) lines.push(`pause  ${state.pauseReason}`);
  return `${lines.join('\n')}\n`;
}

async function formatProjectsBlock(
  home: string,
  projects: ProjectRecord[],
  nowMs: number,
  stallMs: number,
  supervisor?: string,
): Promise<string[]> {
  if (!projects.length) return ['projects: none'];
  const stageMap = await readLaneStages(home, supervisor);
  const blocks: string[] = [];
  for (const project of projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);
    const stalledByLaneId = new Map<string, number>();
    for (const lane of state.lanes) {
      const stall = evaluateLaneStall(lane, stageMap[`${project.slug}:${lane.id}`], nowMs, stallMs);
      if (stall.stalled) stalledByLaneId.set(lane.id, stall.stalledMs);
    }
    blocks.push(formatProjectStatus(project, state, { stalledByLaneId }).trimEnd());
  }
  return blocks;
}

export async function formatRegistryStatus(
  home: string,
  options: { now?: () => number; stallMs?: number; env?: NodeJS.ProcessEnv; supervisor?: string } = {},
): Promise<string> {
  const nowMs = options.now?.() ?? Date.now();
  const stallMs = resolveStallMs(options);
  if (options.supervisor !== undefined) {
    const supervisor = assertSafeSupervisorName(options.supervisor);
    const projects = await projectsForSupervisor(home, supervisor);
    const blocks = await formatProjectsBlock(home, projects, nowMs, stallMs, supervisor);
    const session = await loadSupervisorSession(home, supervisor);
    if (session) {
      blocks.push(`supervisor  ${session.status}  ${session.sessionId}  turns=${session.turnCount}`);
    }
    return `${blocks.join('\n')}\n`;
  }

  const registry = await loadRegistry(home);
  if (!(registry.supervisors?.length)) {
    const blocks = await formatProjectsBlock(home, registry.projects, nowMs, stallMs);
    const session = await loadSupervisorSession(home);
    if (session) {
      blocks.push(`supervisor  ${session.status}  ${session.sessionId}  turns=${session.turnCount}`);
    }
    return `${blocks.join('\n')}\n`;
  }

  const grouped = await groupProjectsBySupervisor(home);
  const defaultSession = await loadSupervisorSession(home, DEFAULT_SUPERVISOR);
  if (defaultSession && !grouped.has(DEFAULT_SUPERVISOR)) {
    grouped.set(DEFAULT_SUPERVISOR, []);
  }
  const blocks: string[] = [];
  for (const [supName, projects] of grouped) {
    blocks.push(`supervisor: ${supName}`);
    blocks.push(...(await formatProjectsBlock(home, projects, nowMs, stallMs, supName)));
    const session = supName === DEFAULT_SUPERVISOR
      ? defaultSession
      : await loadSupervisorSession(home, supName);
    if (session) {
      blocks.push(`supervisor  ${session.status}  ${session.sessionId}  turns=${session.turnCount}`);
    }
  }
  return `${blocks.join('\n')}\n`;
}

export type SuperviseDeps = {
  home?: string;
  supervisor?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: ProcessSpawn;
  entryPath?: string;
  releasesRoot?: string;
  once?: boolean;
  cycleMs?: number;
  ciPollMs?: number;
  heartbeatMs?: number;
  stallMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  installPin?: (checkout: string, sha: string) => Promise<void>;
  upgradeForge?: UpgradeForge;
  onRollback?: (pending: { sha: string; slug: string; issue: number } | null) => Promise<void>;
  session?: SupervisorSession;
  inbox?: ReturnType<typeof openInbox>;
  onError?: (err: unknown) => void | Promise<void>;
  onNote?: (line: string) => void | Promise<void>;
  /** Test hook: the session's advance directive runs this instead of a lane cycle. */
  advanceProject?: (project: ProjectRecord) => Promise<{ restart: boolean }>;
  /** Explicit supervisor harness. Production reads ~/.roundtable/supervisor.json. */
  supervisorBinding?: SupervisorBinding;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  outbox?: OutboxSink;
  fetch?: WebhookFetch;
  /** Test hook: override inbound webhook server startup when inbox port is configured. */
  startWebhookServer?: (options: InboundWebhookServerOptions) => Promise<InboundWebhookServer>;
};

export type InboundWebhookConfig = {
  host: string;
  port: number;
  secret?: string;
};

function parsePort(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    return Number.isInteger(num) && num >= 0 && num <= 65535 ? num : undefined;
  }
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : undefined;
  }
  return undefined;
}

export async function loadInboundWebhookConfig(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InboundWebhookConfig | null> {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(await readFile(join(dataRoot(home), 'supervisor.json'), 'utf8'));
  } catch {
    parsed = null;
  }

  const row = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;

  const envPort = parsePort(env.ROUNDTABLE_INBOX_PORT);
  const filePort = row ? parsePort(row.inboxPort) : undefined;
  const port = envPort ?? filePort;
  if (port === undefined) return null;

  const envHost = typeof env.ROUNDTABLE_INBOX_HOST === 'string' ? env.ROUNDTABLE_INBOX_HOST.trim() : '';
  const fileHost = row && typeof row.inboxHost === 'string' ? row.inboxHost.trim() : '';
  const host = envHost || fileHost || '127.0.0.1';

  const envSecret = typeof env.ROUNDTABLE_INBOX_SECRET === 'string' ? env.ROUNDTABLE_INBOX_SECRET.trim() : '';
  const fileSecret = row && typeof row.inboxSecret === 'string' ? row.inboxSecret.trim() : '';
  const authKey = envSecret || fileSecret || undefined;

  return { host, port, ['secret']: authKey };
}

export const DEFAULT_CYCLE_MS = 300_000;
export const DEFAULT_CI_POLL_MS = 60_000;
const DEFAULT_HEARTBEAT_MS = 6 * 60 * 60 * 1000;

async function hasAnyCiWaitLane(home: string): Promise<boolean> {
  const registry = await loadRegistry(home);
  for (const project of registry.projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);
    if (state.lanes.some((lane) => lane.issue != null && lane.stage === 'ci-wait')) {
      return true;
    }
  }
  return false;
}

type SleepController = {
  wait: (ms: number) => Promise<void>;
  wake: () => void;
  consumePending: () => void;
  dispose: () => void;
};

function createSleepController(customSleep?: (ms: number) => Promise<void>): SleepController {
  let pendingWake = false;
  let disposed = false;
  let currentTimer: ReturnType<typeof setTimeout> | null = null;
  let currentWake: (() => void) | null = null;

  return {
    consumePending() {
      pendingWake = false;
    },
    wake() {
      if (disposed) return;
      if (currentWake) {
        const trigger = currentWake;
        currentWake = null;
        pendingWake = false;
        trigger();
        return;
      }
      pendingWake = true;
    },
    async wait(ms: number) {
      if (disposed) return;
      if (pendingWake) {
        pendingWake = false;
        return;
      }
      if (customSleep) {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            if (currentWake === onWake) currentWake = null;
          };
          const onWake = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
          };
          currentWake = onWake;
          customSleep(ms).then(
            () => {
              if (settled) return;
              settled = true;
              cleanup();
              resolve();
            },
            (err) => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(err);
            },
          );
        });
        return;
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (currentWake === onWake) currentWake = null;
          if (currentTimer === timer) currentTimer = null;
          resolve();
        }, ms);
        const onWake = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (currentWake === onWake) currentWake = null;
          if (currentTimer === timer) currentTimer = null;
          resolve();
        };
        currentTimer = timer;
        currentWake = onWake;
      });
    },
    dispose() {
      disposed = true;
      pendingWake = false;
      if (currentTimer !== null) {
        clearTimeout(currentTimer);
        currentTimer = null;
      }
      if (currentWake !== null) {
        const trigger = currentWake;
        currentWake = null;
        trigger();
      }
    },
  };
}

/**
 * Liveness and pin-upgrade wrapper around the persistent supervisor session.
 * Handles launchd crash-restart counting/rollback, wakes the supervisor session
 * with pending inbox and tick events, and exits with UPGRADE_RESTART_EXIT on pin upgrades.
 */
export async function supervise(deps: SuperviseDeps = {}): Promise<number> {
  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const startsAt = join(dataRoot(home), 'supervisor-starts');
  if (env.ROUNDTABLE_SUPERVISOR === 'launchd') {
    const starts = await recordSupervisedStart(startsAt);
    if (supervisedStartLimitExceeded(starts)) {
      return rollbackPending(deps, home, startsAt);
    }
  }
  const sleepController = createSleepController(deps.sleep);
  const session = deps.session ?? createDefaultSupervisorSession(deps, home);
  const cycleMs = deps.cycleMs ?? DEFAULT_CYCLE_MS;
  const ciPollMs = deps.ciPollMs ?? DEFAULT_CI_POLL_MS;
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  let lastDeliveredFingerprint: string | null = null;
  let lastDeliveredAt: number | null = null;
  let wasQueueEmpty = false;
  let webhookServer: InboundWebhookServer | null = null;

  const webhookConfig = await loadInboundWebhookConfig(home, env);
  if (webhookConfig && (!deps.once || deps.startWebhookServer)) {
    const startServer = deps.startWebhookServer ?? startInboundWebhookServer;
    try {
      webhookServer = await startServer({
        home,
        host: webhookConfig.host,
        port: webhookConfig.port,
        ['secret']: webhookConfig.secret,
        now: deps.now,
        onMessage: (event) => {
          if (!event.deduplicated && !deps.once) {
            sleepController.wake();
          }
        },
      });
      const note = `inbound webhook listening on ${webhookServer.host}:${webhookServer.port}`;
      await appendSupervisorLog(home, note);
      await deps.onNote?.(note);
    } catch (err) {
      const line = oneLine(err instanceof Error ? err.message : String(err));
      const note = `inbound webhook server failed: ${line}`;
      await appendSupervisorLog(home, note);
      await deps.onNote?.(note);
      await deps.onError?.(err);
    }
  }

  try {
    for (;;) {
      sleepController.consumePending();
      let hasCiWaitLanes = false;
      try {
        const inbox = deps.inbox ?? openInbox(home);
        const pending = inbox.rows().filter((row) => !inbox.applied(row.id));
        const nowMs = deps.now?.() ?? Date.now();
        const snapshot = await collectSupervisorSnapshot(home, {
          openForge: deps.openForge,
          env: deps.env,
          now: deps.now,
          stallMs: deps.stallMs,
        });
        hasCiWaitLanes = snapshot.hasCiWaitLanes;
        const queueBecameEmpty = snapshot.queueEmpty && lastDeliveredFingerprint !== null && !wasQueueEmpty;
        const heartbeatDue = lastDeliveredAt !== null && (nowMs - lastDeliveredAt) >= heartbeatMs;
        const skipTick = pending.length === 0
          && lastDeliveredFingerprint !== null
          && snapshot.fingerprint === lastDeliveredFingerprint
          && !queueBecameEmpty
          && !heartbeatDue;

        if (!skipTick) {
          await session.ensureAlive();
          const tick: SupervisorEvent = {
            id: `tick:${nowMs}`,
            kind: 'tick',
            body: { at: new Date(nowMs).toISOString() },
          };
          const outcome = await session.deliver([...pending, tick]);
          for (const row of pending) {
            inbox.markApplied(row.id);
          }
          lastDeliveredFingerprint = snapshot.fingerprint;
          lastDeliveredAt = nowMs;
          wasQueueEmpty = snapshot.queueEmpty;
          if (outcome?.upgradeSha) {
            await applyPinUpgrade(deps, home, startsAt, outcome.upgradeCheckout ?? '', outcome.upgradeSha);
            return UPGRADE_RESTART_EXIT;
          }
          if (outcome?.restart) {
            return UPGRADE_RESTART_EXIT;
          }
          hasCiWaitLanes = await hasAnyCiWaitLane(home);
        }
      } catch (err) {
        const line = oneLine(err instanceof Error ? err.message : String(err));
        await appendSupervisorLog(home, line);
        await deps.onError?.(err);
        if (deps.once) return 1;
      }
      if (deps.once) return 0;
      const waitMs = hasCiWaitLanes && ciPollMs > 0 ? Math.min(cycleMs, ciPollMs) : cycleMs;
      await sleepController.wait(waitMs);
    }
  } finally {
    sleepController.dispose();
    if (webhookServer) {
      try {
        await webhookServer.close();
      } catch (err) {
        const line = oneLine(err instanceof Error ? err.message : String(err));
        const note = `inbound webhook close failed: ${line}`;
        await appendSupervisorLog(home, note);
        await deps.onNote?.(note);
        await deps.onError?.(err);
      }
    }
  }
}

/** Lane cycles run only when the supervisor session emits `advance`. */
export async function runRegisteredCycles(home: string, deps: SuperviseDeps = {}): Promise<{ restart: boolean }> {
  const projects = deps.supervisor !== undefined
    ? await projectsForSupervisor(home, deps.supervisor)
    : (await loadRegistry(home)).projects;
  let restart = false;
  for (const project of projects) {
    try {
      const outcome = deps.advanceProject
        ? await deps.advanceProject(project)
        : await cycleProject(project, home, deps);
      if (outcome.restart) restart = true;
    } catch (err) {
      const line = oneLine(err instanceof Error ? err.message : String(err));
      await appendProjectLog(home, project.slug, line);
    }
  }
  return { restart };
}

export function createDefaultSupervisorSession(deps: SuperviseDeps, home: string): SupervisorSession {
  const onNote = async (line: string) => {
    await appendSupervisorLog(home, line);
    await deps.onNote?.(line);
  };
  const outbox = deps.outbox ?? createDefaultOutboxSink(home, {
    env: deps.env,
    now: deps.now,
    fetch: deps.fetch,
    onNote,
  });
  const control = {
    spawn: deps.spawn,
    env: deps.env,
    now: deps.now,
    stallMs: deps.stallMs,
    binding: deps.supervisorBinding,
    openForge: deps.openForge,
    advance: () => runRegisteredCycles(home, deps),
    onNote,
    outbox,
  };
  const statusOptions = { now: deps.now, stallMs: deps.stallMs, env: deps.env };
  return {
    async ensureAlive() {
      await loadSupervisorBinding(home, control);
      await runSupervisorChat({ home, deps: control, status: await formatRegistryStatus(home, statusOptions) });
    },
    async deliver(events) {
      return deliverSupervisorWake({
        home,
        events,
        status: await formatRegistryStatus(home, statusOptions),
        deps: control,
      });
    },
  };
}

async function applyPinUpgrade(
  deps: SuperviseDeps,
  home: string,
  startsAt: string,
  checkout: string,
  sha: string,
): Promise<void> {
  if (deps.installPin) {
    await deps.installPin(checkout, sha);
    await resetSupervisedStarts(startsAt);
    return;
  }
  const resolvedCheckout = checkout || (await loadRegistry(home)).projects[0]?.checkout || '';
  if (!resolvedCheckout) throw new Error('upgrade requires a repository checkout');
  const spawn = requireSpawn(deps.spawn);
  const releasesRoot = deps.releasesRoot ?? (deps.entryPath ? releasesRootForEntry(deps.entryPath) : defaultReleasesRoot(deps.home ?? homedir(), deps.env ?? process.env));
  if (await pinInstallIsCurrent(releasesRoot, sha)) return;
  const dest = candidateInstallDir(releasesRoot, sha);
  await extractPinFromGitArchive(resolvedCheckout, sha, dest, spawn);
  await activateInstalledPin(releasesRoot, sha);
  await resetSupervisedStarts(startsAt);
}

async function appendSupervisorLog(home: string, line: string): Promise<void> {
  const dir = join(dataRoot(home), 'logs');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'supervisor.log'), `${line.replace(/\n/g, ' ')}\n`);
}

function requireSpawn(spawn: ProcessSpawn | undefined): ProcessSpawn {
  if (!spawn) throw new Error('supervise requires spawn');
  return spawn;
}

async function cycleProject(project: ProjectRecord, home: string, deps: SuperviseDeps): Promise<{ restart: boolean }> {
  const spawn = requireSpawn(deps.spawn);
  const config = await loadProjectConfig(project.checkout);
  const { createLaneServices } = await import('./lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'), deps.env);
  const state = await loadState(home, project.slug, config);
  const log = async (line: string) => { await appendProjectLog(home, project.slug, line); };
  return runProjectCycle({
    config,
    forge: services.forge,
    git: services.git,
    spawn,
    state,
    save: () => saveState(home, project.slug, state),
    now: deps.now,
    log: (line) => { void log(line); },
    home,
    slug: project.slug,
    checkout: project.checkout,
    env: deps.env,
    installPin: async (sha) => applyPinUpgrade(deps, home, join(dataRoot(home), 'supervisor-starts'), project.checkout, sha),
  });
}

export async function rollbackPending(deps: SuperviseDeps, home: string, startsAt: string): Promise<number> {
  const pending = await readPendingPin(home);
  const entryPath = deps.entryPath ?? '';
  const releasesRoot = deps.releasesRoot ?? (entryPath ? releasesRootForEntry(entryPath) : '');
  if (releasesRoot) {
    const failedSha = entryPath
      ? await resolvePinnedSha(entryPath, releasesRoot)
      : ((await readActiveSha(releasesRoot)) ?? 'unknown');
    await runPinRollback({
      workspace: startsAt,
      releasesRoot,
      failedSha,
      forge: deps.upgradeForge,
    });
  }
  if (deps.onRollback) {
    await deps.onRollback(pending);
  } else if (pending) {
    try {
      await labelBlocked(home, pending);
    } catch (err) {
      const line = oneLine(err instanceof Error ? err.message : String(err));
      await appendSupervisorLog(home, line);
    }
  }
  await resetSupervisedStarts(startsAt);
  return UPGRADE_RESTART_EXIT;
}

async function labelBlocked(home: string, pending: { slug: string; issue: number }): Promise<void> {
  const registry = await loadRegistry(home);
  const project = registry.projects.find((row) => row.slug === pending.slug);
  if (!project) return;
  const { createLaneServices } = await import('./lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'));
  await services.forge.addLabels(pending.issue, ['rt:blocked']);
  await services.forge.comment(pending.issue, '<!-- rt:note -->\nThe new pin failed to start and was rolled back.\n');
}

export { UPGRADE_RESTART_EXIT };
