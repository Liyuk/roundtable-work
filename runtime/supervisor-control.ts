/** The supervisor agent session is the control plane. The wrapper only executes its directives. */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createHarness, type HarnessAdapter } from './harness.ts';
import type { LaneForge } from './lanes.ts';
import { loadGlobalConfig, loadProjectConfig, resolveSupervisorRole, type RoleConfig } from './project-config.ts';
import {
  dataRoot,
  loadRegistry,
  projectDir,
  type ProjectRecord,
} from './registry.ts';
import { oneLine } from './redact.ts';
import {
  applyInboxResolutions,
  openSupervisorInbox,
  type SupervisorNotice,
} from './supervisor-inbox.ts';
import {
  createSupervisorSessionRunner,
  type SupervisorTurnResult,
} from './supervisor-session.ts';
import type { ProcessSpawn } from './types.ts';

const ROLE_URL = new URL('./prompts/supervisor-session.md', import.meta.url);
const TRANSCRIPT_LIMIT = 12;

export type SupervisorAction =
  | { type: 'advance' }
  | { type: 'hold'; reason?: string }
  | { type: 'unblock'; issue: number; slug?: string; reply: string; by: string }
  | { type: 'block'; issue: number; slug?: string; reply: string; by: string }
  | { type: 'upgrade'; sha: string; checkout?: string }
  | { type: 'restart' };

export type ControlEvent = {
  id: string;
  kind: string;
  body: Record<string, unknown>;
};

export type ControlWakeResult = {
  restart?: boolean;
  upgradeSha?: string;
  upgradeCheckout?: string;
};

export type SupervisorBinding = {
  adapter: HarnessAdapter;
  model: string;
  effort?: string;
  worktree: string;
  timeoutSec?: number;
};

export type ControlDeps = {
  spawn?: ProcessSpawn;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  binding?: SupervisorBinding;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  advance?: () => Promise<{ restart: boolean }>;
  onNote?: (line: string) => void | Promise<void>;
};

export function parseSupervisorDirectives(text: string): SupervisorAction[] {
  const fence = /```roundtable-directives\s*([\s\S]*?)```/g;
  let body: string | null = null;
  for (const match of text.matchAll(fence)) body = match[1] ?? null;
  if (body == null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const record = parsed && typeof parsed === 'object' ? parsed as { actions?: unknown } : null;
  const raw = Array.isArray(parsed) ? parsed : record && Array.isArray(record.actions) ? record.actions : [];
  const actions: SupervisorAction[] = [];
  for (const item of raw) {
    const action = normalizeAction(item);
    if (action) actions.push(action);
  }
  return actions;
}

function normalizeAction(item: unknown): SupervisorAction | null {
  if (!item || typeof item !== 'object') return null;
  const row = item as Record<string, unknown>;
  if (row.type === 'advance') return { type: 'advance' };
  if (row.type === 'restart') return { type: 'restart' };
  if (row.type === 'hold') {
    return { type: 'hold', ...(typeof row.reason === 'string' && row.reason ? { reason: oneLine(row.reason, 240) } : {}) };
  }
  if (row.type === 'unblock' || row.type === 'block') {
    const issue = positiveInt(row.issue);
    if (issue == null) return null;
    const reply = typeof row.reply === 'string' && row.reply.trim() ? oneLine(row.reply, 500) : row.type;
    const by = typeof row.by === 'string' && row.by.trim() ? oneLine(row.by, 80) : 'owner';
    return {
      type: row.type,
      issue,
      reply,
      by,
      ...(typeof row.slug === 'string' && row.slug.trim() ? { slug: row.slug.trim() } : {}),
    };
  }
  if (row.type === 'upgrade') {
    if (typeof row.sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(row.sha)) return null;
    return {
      type: 'upgrade',
      sha: row.sha,
      ...(typeof row.checkout === 'string' && row.checkout.trim() ? { checkout: row.checkout.trim() } : {}),
    };
  }
  return null;
}

function positiveInt(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

export async function loadSupervisorRolePrompt(): Promise<string> {
  return readFile(ROLE_URL, 'utf8');
}

export function buildSupervisorPrompt(input: {
  role: string;
  status: string;
  events: ControlEvent[];
  pending: SupervisorNotice[];
  transcript: string[];
  ownerMessage?: string;
  mode: 'wake' | 'owner';
}): string {
  const events = input.events.length
    ? input.events.map((event) => `${event.id} ${event.kind} ${oneLine(JSON.stringify(event.body), 400)}`).join('\n')
    : '(none)';
  const pending = input.pending.length
    ? input.pending.map((entry) => {
      const ask = entry.ask ? ` question=${oneLine(entry.ask.question, 200)} default=${entry.ask.defaultOption}` : '';
      return `${entry.id} ${entry.kind} #${entry.issue} ${entry.reason ?? entry.title ?? ''}${ask}`;
    }).join('\n')
    : '(none)';
  const transcript = input.transcript.length ? input.transcript.join('\n') : '(none)';
  const owner = input.ownerMessage?.trim() ? input.ownerMessage.trim() : '(none)';
  return [
    input.role.trim(),
    '',
    `Mode: ${input.mode}`,
    '',
    'Lane status:',
    input.status.trim() || '(no projects)',
    '',
    'Events this wake:',
    events,
    '',
    'Pending blocks and asks:',
    pending,
    '',
    'Recent session transcript:',
    transcript,
    '',
    'Owner message:',
    owner,
  ].join('\n');
}

export async function loadSupervisorBinding(home: string, deps: ControlDeps = {}): Promise<SupervisorBinding> {
  if (deps.binding) {
    if (!deps.binding.adapter.runSession) {
      throw new Error(`harness "${deps.binding.adapter.name}" does not support resumable sessions`);
    }
    return deps.binding;
  }
  const fromFile = await bindingFromFile(home, deps);
  if (fromFile) return fromFile;
  const fromProject = await bindingFromProjects(home, deps);
  if (fromProject) return fromProject;
  throw new Error(
    'supervisor session harness is not configured. Write ~/.roundtable/supervisor.json '
    + '({ "harness", "model", "worktree" }) using agy or command. '
    + 'roundtable supervise will not claim lanes on its own.',
  );
}

async function bindingFromFile(home: string, deps: ControlDeps): Promise<SupervisorBinding | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(dataRoot(home), 'supervisor.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const row = parsed as Record<string, unknown>;
  const harness = typeof row.harness === 'string' ? row.harness.trim() : '';
  const model = typeof row.model === 'string' ? row.model.trim() : '';
  const worktree = typeof row.worktree === 'string' ? row.worktree.trim() : '';
  if (!harness || !model || !worktree) {
    throw new Error('supervisor.json requires harness, model, and worktree');
  }
  const role: RoleConfig = { harness, model };
  if (typeof row.effort === 'string' && row.effort.trim()) role.effort = row.effort.trim();
  if (typeof row.command === 'string' && row.command.trim()) role.command = row.command.trim();
  if (row.jsonSchema === true) role.jsonSchema = true;
  return bindingFromRole(role, worktree, deps, typeof row.timeoutSec === 'number' ? row.timeoutSec : undefined);
}

async function bindingFromProjects(home: string, deps: ControlDeps): Promise<SupervisorBinding | null> {
  const registry = await loadRegistry(home);
  const globalConfig = await loadGlobalConfig(home).catch(() => ({}));
  let fallback: { role: RoleConfig; worktree: string } | null = null;
  for (const project of registry.projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const supervisor = resolveSupervisorRole(config, globalConfig);
    if (supervisor?.harness && supervisor.model) {
      try {
        return bindingFromRole(supervisor, project.checkout, deps);
      } catch (err) {
        if (err instanceof Error && err.message.includes('does not support resumable sessions')) continue;
        throw err;
      }
    }
    if (!fallback && config?.roles.implementer.harness && config.roles.implementer.model) {
      fallback = { role: config.roles.implementer, worktree: project.checkout };
    }
  }
  if (!fallback) return null;
  try {
    return bindingFromRole(fallback.role, fallback.worktree, deps);
  } catch (err) {
    if (err instanceof Error && err.message.includes('does not support resumable sessions')) return null;
    throw err;
  }
}

function bindingFromRole(role: RoleConfig, worktree: string, deps: ControlDeps, timeoutSec?: number): SupervisorBinding {
  if (!deps.spawn) throw new Error('supervise requires spawn');
  const adapter = createHarness({ role, spawn: deps.spawn, env: deps.env });
  if (!adapter.runSession) {
    throw new Error(`harness "${adapter.name}" does not support resumable sessions`);
  }
  return {
    adapter,
    model: role.model,
    effort: role.effort,
    worktree,
    timeoutSec,
  };
}

type TranscriptLine = { role: 'owner' | 'supervisor'; text: string };

function transcriptPath(home: string): string {
  return join(dataRoot(home), 'supervisor-session', 'transcript.jsonl');
}

async function readTranscript(home: string): Promise<TranscriptLine[]> {
  try {
    const text = await readFile(transcriptPath(home), 'utf8');
    const lines: TranscriptLine[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as TranscriptLine;
        if ((parsed.role === 'owner' || parsed.role === 'supervisor') && typeof parsed.text === 'string') {
          lines.push({ role: parsed.role, text: parsed.text });
        }
      } catch {
        // torn or foreign line: skip, the journal is append-only
      }
    }
    return lines;
  } catch {
    return [];
  }
}

async function appendTranscript(home: string, role: TranscriptLine['role'], text: string): Promise<void> {
  const path = transcriptPath(home);
  await mkdir(join(dataRoot(home), 'supervisor-session'), { recursive: true });
  await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), role, text: oneLine(text, 2000) })}\n`);
}

function formatTranscript(lines: TranscriptLine[]): string[] {
  return lines.slice(-TRANSCRIPT_LIMIT).map((line) => `${line.role}: ${oneLine(line.text, 500)}`);
}

export async function executeSupervisorActions(
  actions: SupervisorAction[],
  input: {
    home: string;
    now?: () => number;
    advance?: () => Promise<{ restart: boolean }>;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
  },
): Promise<ControlWakeResult> {
  let restart = false;
  let upgradeSha: string | undefined;
  let upgradeCheckout: string | undefined;
  for (const action of actions) {
    if (action.type === 'hold') continue;
    if (action.type === 'restart') restart = true;
    if (action.type === 'upgrade') {
      upgradeSha = action.sha;
      upgradeCheckout = action.checkout ?? '';
    }
    if (action.type === 'advance' && input.advance) {
      const outcome = await input.advance();
      if (outcome.restart) restart = true;
    }
    if (action.type === 'unblock' || action.type === 'block') {
      await applySessionDecision(input.home, action, input);
    }
  }
  return {
    ...(restart ? { restart } : {}),
    ...(upgradeSha ? { upgradeSha, upgradeCheckout: upgradeCheckout ?? '' } : {}),
  };
}

async function applySessionDecision(
  home: string,
  action: Extract<SupervisorAction, { type: 'unblock' | 'block' }>,
  input: { now?: () => number; openForge?: (project: ProjectRecord) => Promise<LaneForge>; env?: NodeJS.ProcessEnv },
): Promise<void> {
  const now = input.now ?? Date.now();
  const inbox = openSupervisorInbox(home, { now: () => now });
  const resolved = inbox.reply(
    { issue: action.issue, ...(action.slug ? { slug: action.slug } : {}) },
    {
      reply: action.reply,
      by: action.by,
      action: action.type === 'unblock' ? 'resume' : 'block',
      resolvedAt: new Date(now).toISOString(),
    },
  );
  const registry = await loadRegistry(home);
  const projects = registry.projects.filter((project) => !action.slug || project.slug === action.slug);
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  let applied = false;
  for (const project of projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
    } catch {
      continue;
    }
    if (resolved) {
      const outcome = await applyInboxResolutions({
        inbox,
        forge,
        slug: project.slug,
        now,
      });
      if (outcome.resumed.includes(action.issue) || outcome.blocked.includes(action.issue)) applied = true;
    } else if (action.type === 'unblock') {
      applied = await mirrorUnblock(forge, action) || applied;
    } else {
      applied = await mirrorBlock(forge, action) || applied;
    }
  }
  if (!applied && !resolved) {
    throw new Error(`no pending supervisor notice for #${action.issue}`);
  }
}

async function mirrorUnblock(forge: LaneForge, action: Extract<SupervisorAction, { type: 'unblock' }>): Promise<boolean> {
  const issue = (await forge.listIssues()).find((row) => row.number === action.issue && row.state === 'open');
  if (!issue) return false;
  const toRemove = ['rt:blocked', 'rt:ask'].filter((label) => issue.labels.includes(label));
  if (!toRemove.length && issue.labels.includes('rt:go')) return false;
  if (toRemove.length) await forge.removeLabels(issue.number, toRemove);
  if (!issue.labels.includes('rt:go')) await forge.addLabels(issue.number, ['rt:go']);
  await forge.comment(issue.number, `Resolved: ${action.by}\n${action.reply}`);
  return true;
}

async function mirrorBlock(forge: LaneForge, action: Extract<SupervisorAction, { type: 'block' }>): Promise<boolean> {
  const issue = (await forge.listIssues()).find((row) => row.number === action.issue && row.state === 'open');
  if (!issue) return false;
  const toRemove = ['rt:ask', 'rt:wip', 'rt:go'].filter((label) => issue.labels.includes(label));
  if (toRemove.length) await forge.removeLabels(issue.number, toRemove);
  if (!issue.labels.includes('rt:blocked')) await forge.addLabels(issue.number, ['rt:blocked']);
  await forge.comment(issue.number, `Resolved: ${action.by}\n${action.reply}`);
  return true;
}

async function defaultForge(home: string, project: ProjectRecord, env?: NodeJS.ProcessEnv): Promise<LaneForge> {
  const { createLaneServices } = await import('./lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'), env);
  return services.forge;
}

export type ChatResult = {
  sessionId: string;
  resumed: boolean;
  turnCount: number;
  text: string;
  actions: SupervisorAction[];
  pending: SupervisorNotice[];
  wake: ControlWakeResult;
};

export async function runSupervisorChat(input: {
  home: string;
  message?: string;
  status?: string;
  deps?: ControlDeps;
}): Promise<ChatResult> {
  const deps = input.deps ?? {};
  const binding = await loadSupervisorBinding(input.home, deps);
  const now = deps.now ?? Date.now;
  const runner = createSupervisorSessionRunner({
    home: input.home,
    adapter: binding.adapter,
    worktree: binding.worktree,
    model: binding.model,
    effort: binding.effort,
    timeoutSec: binding.timeoutSec,
    now,
    write: true,
  });
  const opened = await runner.startOrResume();
  const inbox = openSupervisorInbox(input.home, { now });
  const message = input.message?.trim() ?? '';
  if (!message) {
    const session = await runner.getSession();
    return {
      sessionId: opened.session.sessionId,
      resumed: opened.resumed,
      turnCount: session?.turnCount ?? opened.session.turnCount,
      text: '',
      actions: [],
      pending: inbox.pending(),
      wake: {},
    };
  }
  await appendTranscript(input.home, 'owner', message);
  const role = await loadSupervisorRolePrompt();
  const prior = await readTranscript(input.home);
  const prompt = buildSupervisorPrompt({
    role,
    status: input.status ?? '',
    events: [],
    pending: inbox.pending(),
    transcript: formatTranscript(prior),
    ownerMessage: message,
    mode: 'owner',
  });
  const turn = await runner.sendTurn(prompt);
  return finishTurn(input.home, turn, deps);
}

export async function deliverSupervisorWake(input: {
  home: string;
  events: ControlEvent[];
  status: string;
  deps?: ControlDeps;
}): Promise<ControlWakeResult> {
  const deps = input.deps ?? {};
  const binding = await loadSupervisorBinding(input.home, deps);
  const now = deps.now ?? Date.now;
  const runner = createSupervisorSessionRunner({
    home: input.home,
    adapter: binding.adapter,
    worktree: binding.worktree,
    model: binding.model,
    effort: binding.effort,
    timeoutSec: binding.timeoutSec,
    now,
    write: true,
  });
  await runner.startOrResume();
  const inbox = openSupervisorInbox(input.home, { now });
  const role = await loadSupervisorRolePrompt();
  const prompt = buildSupervisorPrompt({
    role,
    status: input.status,
    events: input.events,
    pending: inbox.pending(),
    transcript: formatTranscript(await readTranscript(input.home)),
    mode: 'wake',
  });
  const turn = await runner.sendTurn(prompt);
  const finished = await finishTurn(input.home, turn, deps);
  if (!finished.actions.length) {
    await deps.onNote?.('supervisor session returned no directive; holding');
  }
  return finished.wake;
}

async function finishTurn(
  home: string,
  turn: SupervisorTurnResult,
  deps: ControlDeps,
): Promise<ChatResult> {
  if (!turn.outcome.ok) {
    throw new Error(turn.outcome.error ?? 'supervisor turn failed');
  }
  const text = turn.outcome.text ?? '';
  await appendTranscript(home, 'supervisor', text || '(empty)');
  const actions = parseSupervisorDirectives(text);
  const wake = await executeSupervisorActions(actions, {
    home,
    now: deps.now?.(),
    advance: deps.advance,
    openForge: deps.openForge,
    env: deps.env,
  });
  return {
    sessionId: turn.session.sessionId,
    resumed: turn.resumed,
    turnCount: turn.session.turnCount,
    text,
    actions,
    pending: openSupervisorInbox(home, { now: deps.now }).pending(),
    wake,
  };
}

export function formatChatResult(result: ChatResult): string {
  const lines = [
    `session ${result.sessionId}`,
    `resumed ${result.resumed}`,
    `turns ${result.turnCount}`,
  ];
  if (result.pending.length) {
    lines.push('pending');
    for (const entry of result.pending) {
      lines.push(`  ${entry.kind} #${entry.issue} ${entry.reason ?? entry.title ?? ''}`.trimEnd());
    }
  }
  if (result.text) {
    lines.push('---');
    lines.push(result.text.trimEnd());
  }
  for (const action of result.actions) {
    if (action.type === 'unblock' || action.type === 'block') {
      lines.push(`applied ${action.type} #${action.issue} by ${action.by}`);
    } else if (action.type === 'advance') lines.push('applied advance');
    else if (action.type === 'hold') lines.push('applied hold');
    else if (action.type === 'upgrade') lines.push(`applied upgrade ${action.sha}`);
    else if (action.type === 'restart') lines.push('applied restart');
  }
  return `${lines.join('\n')}\n`;
}
