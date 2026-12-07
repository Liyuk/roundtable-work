import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';

import { buildPrompt, poll, type ForgeClient, type ForgeIssue, type GitClient, type PollContext } from './intake.ts';
import { openInbox, type InboxRow } from './inbox.ts';
import {
  runCompletionMerge,
  runRedDefaultBranchRevert,
  type CompletionDeps,
  type CompletionForge,
} from './completion.ts';
import type {
  AdapterNativeRunner,
  CreateAdapterDeps,
  HarnessAdapter,
  RoleRequest,
  RoleResult,
  ProcessSpawn,
  SpawnHandle,
} from './types.ts';

export const CONFIG_REFUSAL = 78;

export type RoleName = 'implementer' | 'reviewer' | 'fixer';

export interface RoleRow {
  mode: 'dispatch' | 'native';
  harness?: string;
  model?: string;
}

export interface Settings {
  version: number;
  e2e: { command: string; timeoutMs: number; checkName: string };
  roles: Record<RoleName, RoleRow>;
  limits: {
    usageCap: number;
    acceptanceRounds: number;
    reviewTimeoutMs: number;
    localCheckMs: number;
    pollMs: number;
    cycleDeadlineMs: number;
    maxTurns: number;
    usagePausePercent: number;
  };
  merge: {
    autoPaths: string[];
    testGlobs: string[];
    safetyPaths: string[];
    requiredChecks: string[];
  };
  upgrade: { follow: boolean };
}

export interface NativeRunner {
  run(request: unknown): Promise<unknown>;
}

export interface DoctorDeps {
  workspace: string;
  entryPath: string;
  settings: Settings;
  native?: NativeRunner | null;
  pathEntries?: string[];
  realpathFn?: (p: string) => Promise<string>;
}

export type RunContext = DoctorDeps & PollContext & {
  usagePercent?: () => Promise<number | null>;
  usageSpawn?: ProcessSpawn;
  spawn?: ProcessSpawn;
  git?: GitClient;
  parentEnv?: NodeJS.ProcessEnv;
};

const FORBIDDEN_ENV_EXACT = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
  'SSH_AUTH_SOCK',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
]);

export function spawnChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      if (FORBIDDEN_ENV_EXACT.has(key)) return false;
      if (key.startsWith('GH_') || key.startsWith('GITHUB_')) return false;
      if (key.endsWith('_TOKEN')) return false;
      return true;
    }),
  );
}

export async function isolatedChildEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
  const ghConfigDir = await mkdtemp(join(tmpdir(), 'rt-gh-config-'));
  const gitConfigDir = await mkdtemp(join(tmpdir(), 'rt-git-config-'));
  const gitConfigGlobal = join(gitConfigDir, 'gitconfig');
  await writeFile(gitConfigGlobal, '', 'utf8');
  const env: NodeJS.ProcessEnv = {
    ...spawnChildEnv(parentEnv),
    GH_CONFIG_DIR: ghConfigDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfigGlobal,
    GIT_TERMINAL_PROMPT: '0',
  };
  return {
    env,
    cleanup: async () => {
      await rm(ghConfigDir, { recursive: true, force: true });
      await rm(gitConfigDir, { recursive: true, force: true });
    },
  };
}

export function issueBranchName(issueNumber: number): string {
  return `rt/${issueNumber}`;
}

type InboxHandle = ReturnType<typeof openInbox>;

export async function runJournalStep(
  inbox: InboxHandle,
  row: InboxRow,
  effect: () => void | Promise<void>,
): Promise<void> {
  if (inbox.applied(row.id)) return;
  if (!inbox.row(row.id)) inbox.append(row);
  await effect();
  if (!inbox.applied(row.id)) inbox.markApplied(row.id);
}

export const USAGE_PAUSE_ROW_ID = 'usage_pause:weekly';

export function parseWeeklyUsagePercent(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const plan = (value as Record<string, unknown>).plan;
  if (!plan || typeof plan !== 'object') return null;
  const weeklyLimit = (plan as Record<string, unknown>).weeklyLimit;
  if (!weeklyLimit || typeof weeklyLimit !== 'object') return null;
  const percent = (weeklyLimit as Record<string, unknown>).percent;
  if (typeof percent !== 'number' || Number.isNaN(percent)) return null;
  return percent;
}

export function usageShouldPause(percent: number | null, threshold: number): boolean {
  return percent === null || percent >= threshold;
}

async function readGrokUsageStdout(spawn: ProcessSpawn, grokCommand: string): Promise<string> {
  return new Promise((resolve) => {
    let stdout = '';
    const child = spawn(grokCommand, ['usage', '--output-format', 'json'], { cwd: '' });
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.on('error', () => resolve(''));
    child.on('close', (code) => resolve(code === 0 ? stdout : ''));
  });
}

export async function readWeeklyUsagePercent(ctx: RunContext): Promise<number | null> {
  if (ctx.usagePercent) return ctx.usagePercent();
  const spawn = ctx.usageSpawn;
  if (!spawn) return null;
  const pathDirs = ctx.pathEntries ?? splitPath(process.env.PATH);
  if (!(await executableOnPath('grok', pathDirs))) return null;
  let stdout = '';
  try {
    stdout = await readGrokUsageStdout(spawn, 'grok');
  } catch {
    return null;
  }
  if (!stdout.trim()) return null;
  try {
    // JSON field path verified in test/pipeline/prove.test.mjs (D12 scratch proof).
    return parseWeeklyUsagePercent(JSON.parse(stdout));
  } catch {
    return null;
  }
}

function recordUsagePause(workspace: string, percent: number | null): void {
  const inbox = openInbox(workspace);
  inbox.append({
    id: USAGE_PAUSE_ROW_ID,
    kind: 'usage_pause',
    body: { percent },
  });
}

export class ConfigRefusal extends Error {
  readonly code = CONFIG_REFUSAL;
  constructor(message: string) {
    super(message);
    this.name = 'ConfigRefusal';
  }
}

function refuse(message: string): never {
  throw new ConfigRefusal(message);
}

const ROLE_NAMES: RoleName[] = ['implementer', 'reviewer', 'fixer'];

export async function loadSettings(workspace: string): Promise<Settings> {
  const file = join(workspace, '.roundtable', 'settings.json');
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    refuse('missing .roundtable/settings.json');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('invalid .roundtable/settings.json');
  }
  return parsed as Settings;
}

function pathInside(child: string, root: string): boolean {
  const c = resolve(child);
  const r = resolve(root);
  if (c === r) return true;
  const rel = relative(r, c);
  return rel !== '' && !rel.startsWith('..') && !rel.includes('..');
}

async function executableOnPath(name: string, dirs: string[]): Promise<boolean> {
  for (const dir of dirs) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      await access(file, constants.X_OK);
      return true;
    } catch {
      /* try next PATH entry */
    }
  }
  return false;
}

function splitPath(pathEnv: string | undefined): string[] {
  if (!pathEnv) return [];
  return pathEnv.split(delimiter).filter(Boolean);
}

export async function doctor(deps: DoctorDeps): Promise<void> {
  const { settings, workspace, entryPath } = deps;
  const realpathFn = deps.realpathFn ?? realpath;

  if (!settings.e2e.command?.trim()) refuse('empty end-to-end command');
  if (!settings.e2e.checkName?.trim()) refuse('empty end-to-end check name');
  if (!settings.merge.requiredChecks?.length) refuse('empty merge.requiredChecks');

  const limits = settings.limits;
  if (limits.usageCap == null || Number.isNaN(Number(limits.usageCap))) {
    refuse('missing usage cap');
  }
  if (limits.acceptanceRounds < 1) refuse('acceptanceRounds below 1');
  if (limits.maxTurns < 1) refuse('maxTurns below 1');
  const pause = limits.usagePausePercent;
  if (pause < 1 || pause > 99) refuse('usagePausePercent outside 1–99');

  const pathDirs = deps.pathEntries ?? splitPath(process.env.PATH);

  for (const role of ROLE_NAMES) {
    const row = settings.roles[role];
    if (!row) refuse(`missing role ${role}`);
    if (row.mode === 'dispatch') {
      if (!row.model?.trim()) refuse(`empty model for dispatch role ${role}`);
      if (row.harness === 'grok') {
        const ok = await executableOnPath('grok', pathDirs);
        if (!ok) refuse('missing grok binary for dispatch role');
      }
    } else if (row.mode === 'native') {
      if (!deps.native) refuse('missing native runner for native role');
    }
  }

  let resolvedEntry: string;
  try {
    resolvedEntry = await realpathFn(entryPath);
  } catch {
    refuse('unresolvable entry path');
  }
  let resolvedWorkspace: string;
  try {
    resolvedWorkspace = await realpathFn(workspace);
  } catch {
    refuse('unresolvable workspace');
  }
  if (pathInside(resolvedEntry, resolvedWorkspace)) {
    refuse('resolved entry inside project checkout');
  }
}

export async function runLoop(ctx: RunContext): Promise<number> {
  try {
    await doctor(ctx);
  } catch (err) {
    if (err instanceof ConfigRefusal) return CONFIG_REFUSAL;
    throw err;
  }

  const usagePercent = await readWeeklyUsagePercent(ctx);
  const paused = usageShouldPause(usagePercent, ctx.settings.limits.usagePausePercent);
  const usagePaused = ctx.usagePaused ?? { value: false };
  usagePaused.value = paused;
  ctx.usagePaused = usagePaused;
  if (paused && ctx.workspace) {
    recordUsagePause(ctx.workspace, usagePercent);
  }

  await poll(ctx);

  if (ctx.workspace && ctx.forge && ctx.settings) {
    const completionForge = ctx.forge as CompletionForge;
    if (typeof completionForge.isDefaultBranchGreen === 'function') {
      const completionDeps: CompletionDeps = {
        workspace: ctx.workspace,
        settings: ctx.settings,
        forge: completionForge,
        scanSecrets: async () => true,
      };
      await runRedDefaultBranchRevert(completionDeps);
      const inbox = openInbox(ctx.workspace);
      const issueClaim = inbox
        .rows()
        .find((row) => row.kind === 'claim' && row.id.startsWith('claim:issue:') && !inbox.applied(row.id));
      const issueNumber = issueClaim?.body?.issue;
      if (typeof issueNumber === 'number') {
        await runCompletionMerge(completionDeps, issueNumber);
      }
    }
  }

  if (ctx.workspace && ctx.forge && ctx.git && ctx.spawn && ctx.native) {
    const inbox = openInbox(ctx.workspace);
    const claim = inbox
      .rows()
      .find((row) => row.kind === 'claim' && !inbox.applied(row.id));
    const issueNumber = claim?.body?.issue;
    if (typeof issueNumber === 'number') {
      await runImplementerPullRequest(ctx, issueNumber);
    }
  }

  return 0;
}

export async function runImplementerPullRequest(ctx: RunContext, issueNumber: number): Promise<void> {
  const workspace = ctx.workspace;
  const forge = ctx.forge as ForgeClient;
  const git = ctx.git as GitClient;
  const spawn = ctx.spawn as ProcessSpawn;
  const native = ctx.native as AdapterNativeRunner;
  if (!workspace) return;

  const inbox = openInbox(workspace);
  const branch = issueBranchName(issueNumber);
  const pushId = `push:${branch}`;
  const skipImplementer = inbox.row(pushId) !== undefined;

  let worktreePath = '';
  await runJournalStep(
    inbox,
    { id: `worktree:issue:${issueNumber}`, kind: 'worktree', body: { issue: issueNumber, branch } },
    async () => {
      worktreePath = await git.ensureWorktree(issueNumber, branch);
    },
  );
  if (!worktreePath) {
    worktreePath = await git.ensureWorktree(issueNumber, branch);
  }

  if (!skipImplementer) {
    const issue = await forge.getIssue(issueNumber);
    if (!issue) return;
    const settings = ctx.settings;
    const adapter = createAdapter({
      settings,
      native,
      spawn,
      grokCommand: 'grok',
      parentEnv: ctx.parentEnv,
    });

    const implId = `implementer:issue:${issueNumber}`;
    if (!inbox.applied(implId)) {
      if (!inbox.row(implId)) {
        inbox.append({ id: implId, kind: 'implementer', body: { issue: issueNumber, branch } });
      }
      const result = await adapter.run({
        role: 'implementer',
        prompt: buildPrompt(issue),
        worktree: worktreePath,
        timeoutMs: settings.limits.cycleDeadlineMs,
        maxTurns: settings.limits.maxTurns,
        write: true,
      });
      if (result.status !== 'ok') {
        inbox.append({
          id: `implementer:outcome:${issueNumber}`,
          kind: 'implementer_outcome',
          body: { issue: issueNumber, status: result.status, runId: result.runId },
        });
        return;
      }
      const implementerRunRowId = `implementer:run:${issueNumber}`;
      if (!inbox.row(implementerRunRowId)) {
        inbox.append({
          id: implementerRunRowId,
          kind: 'implementer_run',
          body: { issue: issueNumber, runId: result.runId, head: result.head },
        });
      }
      inbox.markApplied(implId);
    }
  }

  await runJournalStep(inbox, { id: pushId, kind: 'push', body: { branch, issue: issueNumber } }, async () => {
    await git.pushBranch(branch, worktreePath);
  });

  await runJournalStep(inbox, { id: `pr:${branch}`, kind: 'pr', body: { branch, issue: issueNumber } }, async () => {
    const existing = await forge.findPullRequestForBranch(branch);
    if (existing) return;
    await forge.createPullRequest({
      branch,
      title: `Issue #${issueNumber}`,
      body: `Closes #${issueNumber}`,
    });
  });

  await runReviewerPullRequest(ctx, issueNumber);
}

export function reviewJournalId(head: string): string {
  return `review:${head}`;
}

export function reviewIsTerminal(row: InboxRow | undefined): boolean {
  if (!row || row.kind !== 'review') return false;
  const status = row.body.status;
  if (status === 'timeout') return true;
  if (status === 'ok' && row.body.verdict != null) return true;
  return false;
}

export function implementerRunId(inbox: InboxHandle, issueNumber: number): string | null {
  const runRow = inbox.row(`implementer:run:${issueNumber}`);
  const runId = runRow?.body?.runId;
  return typeof runId === 'string' && runId.length > 0 ? runId : null;
}

export function reviewPassesMergeGate(
  row: InboxRow | undefined,
  implementerId: string | null,
  fixerId: string | null = null,
): boolean {
  if (!row || row.kind !== 'review') return false;
  if (row.body.status !== 'ok' || row.body.verdict !== 'pass') return false;
  const runId = row.body.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  if (implementerId && runId === implementerId) return false;
  if (fixerId && runId === fixerId) return false;
  return true;
}

function buildReviewPrompt(issue: ForgeIssue, input: { branch: string; head: string }): string {
  return [
    `Review the open pull request on branch ${input.branch} at head ${input.head}.`,
    'Reply with a JSON RoleResult; set verdict to pass, reject, or block.',
    buildPrompt(issue),
  ].join('\n\n');
}

export async function runReviewerPullRequest(ctx: RunContext, issueNumber: number): Promise<void> {
  const workspace = ctx.workspace;
  const forge = ctx.forge as ForgeClient;
  const git = ctx.git as GitClient;
  const spawn = ctx.spawn as ProcessSpawn;
  const native = ctx.native as AdapterNativeRunner;
  if (!workspace) return;

  const branch = issueBranchName(issueNumber);
  const pr = await forge.findPullRequestForBranch(branch);
  if (!pr) return;

  const head = pr.headSha;
  if (!head) return;

  const inbox = openInbox(workspace);
  const reviewId = reviewJournalId(head);
  if (reviewIsTerminal(inbox.row(reviewId))) return;

  const issue = await forge.getIssue(issueNumber);
  if (!issue) return;

  const settings = ctx.settings;
  const adapter = createAdapter({
    settings,
    native,
    spawn,
    grokCommand: 'grok',
    parentEnv: ctx.parentEnv,
  });

  const worktreePath = await git.ensureWorktree(issueNumber, branch);
  await git.checkoutHead(worktreePath, head);
  const result = await adapter.run({
    role: 'reviewer',
    prompt: buildReviewPrompt(issue, { branch, head }),
    worktree: worktreePath,
    timeoutMs: settings.limits.reviewTimeoutMs,
    maxTurns: settings.limits.maxTurns,
    write: false,
  });

  const body: Record<string, unknown> = {
    issue: issueNumber,
    branch,
    head,
    status: result.status,
    verdict: result.verdict,
    runId: result.runId,
    implementerRunId: implementerRunId(inbox, issueNumber),
  };

  if (!reviewIsTerminal({ id: reviewId, kind: 'review', body } as InboxRow)) return;
  if (!inbox.row(reviewId)) {
    inbox.append({ id: reviewId, kind: 'review', body });
  }
}

const SHIPPED_HARNESS = 'grok';

const ROLE_RESULT_SCHEMA = {
  type: 'object',
  required: ['runId', 'status', 'verdict', 'head', 'artifacts', 'evidence', 'usage'],
  properties: {
    runId: { type: 'string' },
    status: { enum: ['ok', 'timeout', 'error', 'budget'] },
    verdict: { anyOf: [{ enum: ['pass', 'reject', 'block'] }, { type: 'null' }] },
    head: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    artifacts: { type: 'array', items: { type: 'string' } },
    evidence: { type: 'array', items: { type: 'string' } },
    usage: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          required: ['input', 'output', 'parseOk'],
          properties: {
            input: { type: 'number' },
            output: { type: 'number' },
            parseOk: { type: 'boolean' },
          },
        },
      ],
    },
  },
};

const ROLE_PROMPTS: Record<RoleName, string> = {
  implementer: 'You are the implementer for Roundtable v2.',
  reviewer: 'You are the reviewer for Roundtable v2.',
  fixer: 'You are the fixer for Roundtable v2.',
};

const CAPTURE_LIMIT_BYTES = 1024 * 1024;

export function appendCaptured(current: string, chunk: Buffer): string {
  const next = current + chunk.toString();
  if (next.length <= CAPTURE_LIMIT_BYTES) return next;
  return next.slice(-CAPTURE_LIMIT_BYTES);
}

function isWeeklyLimit(text: string): boolean {
  return /weekly[- ]limit|weekly limit/i.test(text);
}

function bareError(runId = ''): RoleResult {
  return {
    runId: runId || randomUUID(),
    status: 'error',
    verdict: null,
    head: null,
    artifacts: [],
    evidence: [],
    usage: null,
  };
}

function withAdapterRunId(runId: string, result: RoleResult): RoleResult {
  return { ...result, runId };
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isRoleUsage(value: unknown): value is NonNullable<RoleResult['usage']> {
  if (!value || typeof value !== 'object') return false;
  const u = value as Record<string, unknown>;
  return typeof u.input === 'number' && typeof u.output === 'number' && typeof u.parseOk === 'boolean';
}

export function validateRoleResult(value: unknown): value is RoleResult {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  if (!isString(r.runId)) return false;
  if (!['ok', 'timeout', 'error', 'budget'].includes(String(r.status))) return false;
  if (r.verdict !== null && !['pass', 'reject', 'block'].includes(String(r.verdict))) return false;
  if (r.head !== null && !isString(r.head)) return false;
  if (!isStringArray(r.artifacts) || !isStringArray(r.evidence)) return false;
  if (r.usage !== null && !isRoleUsage(r.usage)) return false;
  return true;
}

function resolveRoleRow(settings: Settings, role: RoleName): RoleRow {
  const row = settings.roles[role];
  if (!row) throw new Error(`unknown role: ${role}`);
  return row;
}

export function assertDispatchTarget(
  settings: Settings,
  role: RoleName,
  attempt: { harness?: string; model?: string } = {},
): { harness: string; model: string } {
  const row = resolveRoleRow(settings, role);
  if (row.mode !== 'dispatch') throw new Error(`role "${role}" is not dispatch`);
  const harness = row.harness ?? '';
  const model = row.model ?? '';
  if (attempt.harness !== undefined && attempt.harness !== harness) {
    throw new Error(`role "${role}" is dispatched to harness "${harness}"; refusing "${attempt.harness}"`);
  }
  if (attempt.model !== undefined && attempt.model !== model) {
    throw new Error(`role "${role}" is dispatched to model "${model}"; refusing "${attempt.model}"`);
  }
  if (harness !== SHIPPED_HARNESS) {
    throw new Error(`unsupported harness: ${harness}`);
  }
  if (!model) throw new Error('dispatch row requires a model');
  return { harness, model };
}

function buildGrokArgs(input: {
  promptFile: string;
  systemPromptFile: string;
  schemaFile: string;
  cwd: string;
  model: string;
  maxTurns: number;
  role: RoleName;
  safetyPaths: string[];
}): string[] {
  const args = [
    '--prompt-file', input.promptFile,
    '--system-prompt-file', input.systemPromptFile,
    '--cwd', input.cwd,
    '--output-format', 'json',
    '--json-schema', input.schemaFile,
    '-m', input.model,
    '--max-turns', String(input.maxTurns),
    '--no-memory',
  ];

  if (input.role === 'reviewer') {
    args.push('--permission-mode', 'dontAsk', '--sandbox');
  } else {
    args.push('--permission-mode', 'acceptEdits');
    for (const p of input.safetyPaths) args.push('--deny', p);
  }

  return args;
}

async function runGrokProcess(
  spawn: CreateAdapterDeps['spawn'],
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  parentEnv?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const { env, cleanup } = await isolatedChildEnv(parentEnv ?? process.env);
  try {
    return await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child: SpawnHandle | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child?.kill('SIGTERM');
    }, timeoutMs);

    child = spawn(command, args, {
      cwd,
      env,
    });
    child.stdout?.on('data', (chunk) => { stdout = appendCaptured(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = appendCaptured(stderr, chunk); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
  } finally {
    await cleanup();
  }
}

async function grokDispatch(
  deps: CreateAdapterDeps,
  request: RoleRequest,
): Promise<RoleResult> {
  const runId = randomUUID();
  const { model } = assertDispatchTarget(deps.settings, request.role);
  const command = deps.grokCommand ?? 'grok';
  const safetyPaths = deps.settings.merge?.safetyPaths ?? [];
  const tmpDir = await mkdtemp(join(tmpdir(), 'rt-adapter-'));

  const promptFile = join(tmpDir, 'prompt.txt');
  const systemPromptFile = join(tmpDir, 'system-prompt.txt');
  const schemaFile = join(tmpDir, 'role-result.schema.json');

  try {
    await writeFile(promptFile, request.prompt, 'utf8');
    await writeFile(systemPromptFile, ROLE_PROMPTS[request.role], 'utf8');
    await writeFile(schemaFile, `${JSON.stringify(ROLE_RESULT_SCHEMA)}\n`, 'utf8');

    const args = buildGrokArgs({
      promptFile,
      systemPromptFile,
      schemaFile,
      cwd: request.worktree,
      model,
      maxTurns: request.maxTurns,
      role: request.role,
      safetyPaths,
    });

    if (args.some((a) => a === '--worktree' || a === '--worktree-ref')) {
      throw new Error('worktree flags are not allowed');
    }

    const outcome = await runGrokProcess(
      deps.spawn,
      command,
      args,
      request.worktree,
      request.timeoutMs,
      deps.parentEnv,
    );

    if (outcome.timedOut) {
      return withAdapterRunId(runId, { ...bareError(), status: 'timeout' });
    }

    const merged = `${outcome.stdout}\n${outcome.stderr}`;
    if (outcome.code !== 0) {
      if (isWeeklyLimit(merged)) {
        return withAdapterRunId(runId, { ...bareError(), status: 'budget' });
      }
      return withAdapterRunId(runId, bareError());
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(outcome.stdout);
    } catch {
      return withAdapterRunId(runId, bareError());
    }

    if (!validateRoleResult(parsed)) {
      return withAdapterRunId(runId, bareError());
    }

    return withAdapterRunId(runId, parsed);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export function createAdapter(deps: CreateAdapterDeps): HarnessAdapter {
  if (!deps.spawn) throw new Error('createAdapter requires spawn');
  if (!deps.settings) throw new Error('createAdapter requires settings');
  if (!deps.native) throw new Error('createAdapter requires native');

  return {
    async run(request: RoleRequest): Promise<RoleResult> {
      const row = resolveRoleRow(deps.settings, request.role);
      if (row.mode === 'native') {
        return deps.native.run(request);
      }
      return grokDispatch(deps, request);
    },
  };
}

export function roleResultSchema() {
  return ROLE_RESULT_SCHEMA;
}

export { SHIPPED_HARNESS, ROLE_PROMPTS };