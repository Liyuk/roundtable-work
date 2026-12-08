/** Liveness, crash-restart/rollback, and pin-upgrade wrapper + persistent supervisor control plane. */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { createHarness, type HarnessAdapter } from './harness.ts';
import { openInbox, type InboxRow } from './inbox.ts';
import {
  advanceLanes,
  claimLaneIssue,
  displayStage,
  pauseProject,
  runProjectCycle,
  splitProjectRequirements,
  unblockLaneIssue,
  type LaneCycleDeps,
  type LaneForge,
  type LaneGit,
} from './lanes.ts';
import { defaultProjectConfig, loadProjectConfig, type ProjectConfig } from './project-config.ts';
import {
  appendProjectLog,
  dataRoot,
  loadRegistry,
  loadState,
  loadSupervisorSession,
  projectDir,
  readPendingPin,
  saveState,
  type ProjectRecord,
  type ProjectState,
} from './registry.ts';
import { oneLine } from './redact.ts';
import { createSupervisorSessionRunner, type SupervisorSessionRunner } from './supervisor-session.ts';
import {
  activateInstalledPin,
  candidateInstallDir,
  defaultReleasesRoot,
  extractPinFromGitArchive,
  pinInstallIsCurrent,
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

export function formatProjectStatus(record: Pick<ProjectRecord, 'owner' | 'repo'>, state: ProjectState): string {
  const lines = [`${record.owner}/${record.repo}`];
  for (const lane of state.lanes) {
    if (lane.issue == null) {
      lines.push(`lane ${lane.id}  idle`);
      continue;
    }
    lines.push([
      `lane ${lane.id}`,
      `#${lane.issue}`,
      lane.title || '(untitled)',
      displayStage(lane),
      lane.startedAt ?? '',
      lane.lastLog,
    ].join('  '));
  }
  if (state.pauseReason) lines.push(`pause  ${state.pauseReason}`);
  return `${lines.join('\n')}\n`;
}

export async function formatRegistryStatus(home: string): Promise<string> {
  const registry = await loadRegistry(home);
  const blocks: string[] = [];
  if (!registry.projects.length) {
    blocks.push('projects: none');
  } else {
    for (const project of registry.projects) {
      let config;
      try {
        config = await loadProjectConfig(project.checkout);
      } catch {
        config = undefined;
      }
      const state = await loadState(home, project.slug, config);
      blocks.push(formatProjectStatus(project, state).trimEnd());
    }
  }
  const session = await loadSupervisorSession(home);
  if (session) {
    blocks.push(`supervisor  ${session.status}  ${session.sessionId}  turns=${session.turnCount}`);
  }
  return `${blocks.join('\n')}\n`;
}

export type ProjectLaneServices = {
  forge: LaneForge;
  git: LaneGit;
};

export type SupervisorDirective =
  | { action: 'claim'; project?: string; issue?: number; lane?: string }
  | { action: 'advance'; project?: string; lane?: string; split?: boolean }
  | { action: 'unblock'; project?: string; issue?: number; lane?: string; reason?: string }
  | { action: 'pause'; project?: string; reason: string; until?: string }
  | { action: 'reply'; project?: string; issue?: number; inboxId?: string; message: string };

export type ParsedSupervisorResponse = {
  directives: SupervisorDirective[];
  reply?: string;
};

export type SuperviseDeps = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: ProcessSpawn;
  entryPath?: string;
  releasesRoot?: string;
  once?: boolean;
  cycleMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  installPin?: (checkout: string, sha: string) => Promise<void>;
  upgradeForge?: UpgradeForge;
  onRollback?: (pending: { sha: string; slug: string; issue: number } | null) => Promise<void>;
  session?: SupervisorSession;
  supervisorAdapter?: HarnessAdapter;
  supervisorRunner?: SupervisorSessionRunner;
  projectServices?: (project: ProjectRecord) => Promise<ProjectLaneServices> | ProjectLaneServices;
  inbox?: ReturnType<typeof openInbox>;
  onError?: (err: unknown) => void | Promise<void>;
};

const DEFAULT_CYCLE_MS = 300_000;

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
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  const session = deps.session ?? createDefaultSupervisorSession(deps, home);
  const cycleMs = deps.cycleMs ?? DEFAULT_CYCLE_MS;

  for (;;) {
    try {
      await session.ensureAlive();
      const inbox = deps.inbox ?? openInbox(home);
      const pending = inbox.rows().filter((row) => !inbox.applied(row.id));
      const nowMs = deps.now?.() ?? Date.now();
      const tick: SupervisorEvent = {
        id: `tick:${nowMs}`,
        kind: 'tick',
        body: { at: new Date(nowMs).toISOString() },
      };
      const outcome = await session.deliver([...pending, tick]);
      for (const row of pending) {
        inbox.markApplied(row.id);
      }
      if (outcome?.upgradeSha) {
        await applyPinUpgrade(deps, outcome.upgradeCheckout ?? '', outcome.upgradeSha);
        return UPGRADE_RESTART_EXIT;
      }
      if (outcome?.restart) {
        return UPGRADE_RESTART_EXIT;
      }
    } catch (err) {
      const line = oneLine(err instanceof Error ? err.message : String(err));
      await appendSupervisorLog(home, line);
      await deps.onError?.(err);
      if (deps.once) return 1;
    }
    if (deps.once) return 0;
    await sleep(cycleMs);
  }
}

export function createDefaultSupervisorSession(deps: SuperviseDeps, home: string): SupervisorSession {
  let runnerPromise: Promise<SupervisorSessionRunner> | null = null;
  const getRunner = () => {
    if (!runnerPromise) {
      runnerPromise = deps.supervisorRunner
        ? Promise.resolve(deps.supervisorRunner)
        : resolveSupervisorRunner(deps, home);
    }
    return runnerPromise;
  };

  return {
    async ensureAlive() {
      const runner = await getRunner();
      await runner.startOrResume();
    },
    async deliver(events: SupervisorEvent[]) {
      const runner = await getRunner();
      const prompt = await buildSupervisorTurnPrompt(home, events);
      const turn = await runner.sendTurn(prompt);
      if (!turn.outcome.ok) {
        throw new Error(turn.outcome.error ?? 'supervisor turn failed');
      }
      const parsed = parseSupervisorDirectives(turn.outcome.text);
      if (parsed.reply) {
        await appendSupervisorLog(home, `reply: ${oneLine(parsed.reply)}`);
      }
      return executeSupervisorDirectives(deps, home, parsed.directives);
    },
  };
}

const SUPERVISOR_PROMPT_URL = new URL('./prompts/supervisor.md', import.meta.url);

async function loadSupervisorInstructions(): Promise<string> {
  try {
    return (await readFile(SUPERVISOR_PROMPT_URL, 'utf8')).trim();
  } catch {
    return 'You are the persistent supervisor control plane. Respond with JSON { "directives": [...] }.';
  }
}

function pickSupervisorRole(config: ProjectConfig | undefined) {
  if (!config) return undefined;
  for (const name of ['splitter', 'implementer'] as const) {
    const role = config.roles[name];
    if (role.harness === 'agy' || role.harness === 'command' || Boolean(role.command)) return role;
  }
  return undefined;
}

async function resolveSupervisorRunner(deps: SuperviseDeps, home: string): Promise<SupervisorSessionRunner> {
  const [existing, registry] = await Promise.all([
    loadSupervisorSession(home),
    loadRegistry(home),
  ]);
  const worktree = registry.projects[0]?.checkout ?? process.cwd();
  let projectConfig: ProjectConfig | undefined;
  try {
    projectConfig = await loadProjectConfig(worktree);
  } catch {
    projectConfig = undefined;
  }
  const roleConfig = pickSupervisorRole(projectConfig);
  const harness = existing?.harness || roleConfig?.harness || 'agy';
  const model = existing?.model || roleConfig?.model || 'gemini-4-hydrogen-medium';
  const effort = roleConfig?.effort;
  const adapter = deps.supervisorAdapter ?? createHarness({
    role: {
      harness,
      model,
      effort,
      command: roleConfig?.command,
      jsonSchema: roleConfig?.jsonSchema,
    },
    spawn: deps.spawn,
    env: deps.env,
  });
  return createSupervisorSessionRunner({
    home,
    adapter,
    worktree,
    model,
    effort,
    now: deps.now,
  });
}

function isAskOrBlockEvent(event: SupervisorEvent): boolean {
  return event.kind === 'ask' || event.kind === 'block' || event.kind === 'blocked' || event.kind === 'owner_reply';
}

export async function buildSupervisorTurnPrompt(home: string, events: SupervisorEvent[]): Promise<string> {
  const [instructions, registryStatus, registry] = await Promise.all([
    loadSupervisorInstructions(),
    formatRegistryStatus(home),
    loadRegistry(home),
  ]);

  const projectSnapshots: Array<{
    slug: string;
    repo: string;
    checkout: string;
    pauseReason: string | null;
    pauseUntil: string | null;
    pendingPin: string | null;
    lanes: Array<{
      id: string;
      issue: number | null;
      title: string;
      stage: string;
      fixRound: number;
      failedRounds: number;
      pr: number | null;
      head: string | null;
      lastLog: string;
    }>;
  }> = [];

  for (const project of registry.projects) {
    let config: ProjectConfig | undefined;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);
    projectSnapshots.push({
      slug: project.slug,
      repo: `${project.owner}/${project.repo}`,
      checkout: project.checkout,
      pauseReason: state.pauseReason,
      pauseUntil: state.pauseUntil,
      pendingPin: state.pendingPin,
      lanes: state.lanes.map((lane) => ({
        id: lane.id,
        issue: lane.issue,
        title: lane.title,
        stage: displayStage(lane),
        fixRound: lane.fixRound,
        failedRounds: lane.failedRounds,
        pr: lane.pr,
        head: lane.head,
        lastLog: lane.lastLog,
      })),
    });
  }

  const asksAndBlocks = events.filter(isAskOrBlockEvent);
  const otherEvents = events.filter((event) => !isAskOrBlockEvent(event));

  return [
    instructions,
    '## Registry Status',
    registryStatus.trimEnd(),
    '## Lane State',
    JSON.stringify(projectSnapshots, null, 2),
    '## Pending Inbox Asks & Blocks',
    asksAndBlocks.length ? JSON.stringify(asksAndBlocks, null, 2) : '[]',
    '## Other Wake Events',
    otherEvents.length ? JSON.stringify(otherEvents, null, 2) : '[]',
  ].join('\n\n');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function strOrUndef(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numOrUndef(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractJsonPayload(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch { /* fall through */ }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch { /* fall through */ }
  }
  const objStart = trimmed.indexOf('{');
  const arrStart = trimmed.indexOf('[');
  const start = objStart >= 0 && (arrStart < 0 || objStart < arrStart) ? objStart : arrStart;
  if (start < 0) return null;
  const openChar = trimmed[start];
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(trimmed.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function normalizeDirective(raw: unknown): SupervisorDirective | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const action = strOrUndef(rec.action);
  const project = strOrUndef(rec.project);
  if (action === 'claim') {
    return { action, project, issue: numOrUndef(rec.issue), lane: strOrUndef(rec.lane) };
  }
  if (action === 'advance') {
    return {
      action,
      project,
      lane: strOrUndef(rec.lane),
      split: typeof rec.split === 'boolean' ? rec.split : undefined,
    };
  }
  if (action === 'unblock') {
    return {
      action,
      project,
      issue: numOrUndef(rec.issue),
      lane: strOrUndef(rec.lane),
      reason: strOrUndef(rec.reason),
    };
  }
  if (action === 'pause') {
    const reason = strOrUndef(rec.reason) ?? 'paused by supervisor';
    return { action, project, reason, until: strOrUndef(rec.until) };
  }
  if (action === 'reply') {
    const message = strOrUndef(rec.message);
    if (!message) return null;
    return {
      action,
      project,
      issue: numOrUndef(rec.issue),
      inboxId: strOrUndef(rec.inboxId),
      message,
    };
  }
  return null;
}

export function parseSupervisorDirectives(text: string): ParsedSupervisorResponse {
  const payload = extractJsonPayload(text);
  if (Array.isArray(payload)) {
    return {
      directives: payload.map(normalizeDirective).filter((d): d is SupervisorDirective => d !== null),
    };
  }
  const rec = asRecord(payload);
  if (!rec) {
    const reply = text.trim() || undefined;
    return { directives: [], reply };
  }
  const rawList = Array.isArray(rec.directives) ? rec.directives : [];
  const directives = rawList.map(normalizeDirective).filter((d): d is SupervisorDirective => d !== null);
  const reply = strOrUndef(rec.reply);
  return { directives, reply };
}

type ProjectContext = {
  project: ProjectRecord;
  config: ProjectConfig;
  state: ProjectState;
  services: ProjectLaneServices;
  laneDeps: LaneCycleDeps;
};

async function executeSupervisorDirectives(
  deps: SuperviseDeps,
  home: string,
  directives: SupervisorDirective[],
): Promise<SupervisorWakeResult> {
  if (!directives.length) return { restart: false };
  const registry = await loadRegistry(home);
  const contexts = new Map<string, ProjectContext>();
  let restart = false;

  const resolveProject = (target?: string): ProjectRecord | null => {
    if (target) {
      return registry.projects.find((p) => p.slug === target || `${p.owner}/${p.repo}` === target) ?? null;
    }
    return registry.projects.length === 1 ? registry.projects[0] : null;
  };

  const getContext = async (target?: string): Promise<ProjectContext | null> => {
    const project = resolveProject(target);
    if (!project) return null;
    const cached = contexts.get(project.slug);
    if (cached) return cached;

    let config: ProjectConfig;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = defaultProjectConfig();
    }
    const services = deps.projectServices
      ? await deps.projectServices(project)
      : await (await import('./lane-host.ts')).createLaneServices(
        project.checkout,
        join(projectDir(home, project.slug), 'worktrees'),
        deps.env,
      );
    const state = await loadState(home, project.slug, config);
    const log = (line: string) => { void appendProjectLog(home, project.slug, line); };
    const laneDeps: LaneCycleDeps = {
      config,
      forge: services.forge,
      git: services.git,
      spawn: deps.spawn ?? (() => { throw new Error('supervise requires spawn'); }),
      state,
      save: () => saveState(home, project.slug, state),
      now: deps.now,
      log,
      home,
      slug: project.slug,
      env: deps.env,
      installPin: async (sha) => applyPinUpgrade(deps, project.checkout, sha),
    };
    const ctx: ProjectContext = { project, config, state, services, laneDeps };
    contexts.set(project.slug, ctx);
    return ctx;
  };

  for (const directive of directives) {
    if (directive.action === 'reply') {
      const ctx = await getContext(directive.project);
      if (ctx && directive.issue != null) {
        await ctx.services.forge.comment(directive.issue, directive.message);
        await appendProjectLog(home, ctx.project.slug, `replied on #${directive.issue}: ${oneLine(directive.message)}`);
      }
      await appendSupervisorLog(home, `directive reply${directive.inboxId ? ` (${directive.inboxId})` : ''}: ${oneLine(directive.message)}`);
      continue;
    }

    const ctx = await getContext(directive.project);
    if (!ctx) {
      await appendSupervisorLog(home, `directive ${directive.action} skipped: unknown project ${directive.project ?? '(unspecified)'}`);
      continue;
    }

    if (directive.action === 'claim') {
      await claimLaneIssue(ctx.laneDeps, { issue: directive.issue, laneId: directive.lane });
    } else if (directive.action === 'advance') {
      if (directive.split) {
        await splitProjectRequirements({ ...ctx.laneDeps, checkout: ctx.project.checkout });
      }
      const outcome = await advanceLanes(ctx.laneDeps, { laneId: directive.lane });
      if (outcome.restart) restart = true;
    } else if (directive.action === 'unblock') {
      await unblockLaneIssue(ctx.laneDeps, {
        issue: directive.issue,
        laneId: directive.lane,
        reason: directive.reason,
      });
    } else if (directive.action === 'pause') {
      await pauseProject(ctx.laneDeps, {
        reason: directive.reason,
        until: directive.until,
      });
    }
  }

  return { restart };
}

async function applyPinUpgrade(deps: SuperviseDeps, checkout: string, sha: string): Promise<void> {
  if (deps.installPin) {
    await deps.installPin(checkout, sha);
    return;
  }
  const spawn = requireSpawn(deps.spawn);
  const releasesRoot = deps.releasesRoot ?? (deps.entryPath ? releasesRootForEntry(deps.entryPath) : defaultReleasesRoot(checkout));
  if (await pinInstallIsCurrent(releasesRoot, sha)) return;
  const dest = candidateInstallDir(releasesRoot, sha);
  await extractPinFromGitArchive(checkout, sha, dest, spawn);
  await activateInstalledPin(releasesRoot, sha);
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

export async function rollbackPending(deps: SuperviseDeps, home: string, startsAt: string): Promise<number> {
  const pending = await readPendingPin(home);
  const entryPath = deps.entryPath ?? '';
  const releasesRoot = deps.releasesRoot ?? (entryPath ? releasesRootForEntry(entryPath) : '');
  if (releasesRoot && deps.upgradeForge && entryPath) {
    const failedSha = await resolvePinnedSha(entryPath, releasesRoot);
    await runPinRollback({
      workspace: startsAt,
      releasesRoot,
      failedSha,
      forge: deps.upgradeForge,
    });
  }
  if (deps.onRollback) await deps.onRollback(pending);
  else if (pending) await labelBlocked(home, pending);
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

export { runProjectCycle, UPGRADE_RESTART_EXIT };
