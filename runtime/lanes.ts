/** One lane takes an issue from claim through squash merge. GitHub is the resume authority. */
import { stripHtmlComments } from './intake.ts';
import { createHarness, quotaDecision, runWithPolicy, type HarnessAdapter, type HarnessOutcome } from './harness.ts';
import type { ProjectConfig } from './project-config.ts';
import { writePendingPin, type LaneState, type ProjectState } from './registry.ts';
import { diffHasSecret, oneLine, redactDiff } from './redact.ts';
import { assertLanePush } from './git-github.ts';
import { settleAsks } from './ask.ts';
import { splitOpenRequirements } from './split.ts';
import type { ProcessSpawn } from './types.ts';

export const PR_SIGN_OFF = '— 鹿目圆';

export function laneBranch(issue: number): string {
  return `rt/${issue}`;
}

export function pullRequestBody(issue: number): string {
  return `Closes #${issue}\n\n${PR_SIGN_OFF}\n`;
}

export function blockedNote(reason: string): string {
  return `<!-- rt:note -->\n${oneLine(reason, 1200)}\n`;
}

export function displayStage(lane: LaneState): string {
  if (lane.stage === 'fix') return `fix ${Math.max(1, lane.fixRound)}`;
  return lane.stage;
}

export function isTestPath(path: string): boolean {
  return /(^|\/)test\/.+\.(mjs|cjs|js|ts)$/.test(path) || /\.(test|spec)\.(mjs|cjs|js|ts|tsx)$/.test(path);
}

export function listedPaths(body: string): string[] {
  const text = stripHtmlComments(body);
  const found = new Set<string>();
  const filesLine = text.match(/^Files:\s*(.+)$/im);
  if (filesLine) {
    for (const part of filesLine[1].split(/[\s,]+/)) {
      const cleaned = part.replace(/^[`'"[]|[`'"\]]$/g, '');
      if (cleaned.includes('/') || /\.[A-Za-z0-9]+$/.test(cleaned)) found.add(cleaned);
    }
  }
  for (const match of text.matchAll(/(?:^|[\s`'])((?:[\w.-]+\/)+[\w.-]+\.[\w.-]+)/g)) found.add(match[1]);
  return [...found];
}

export type IssueCard = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: 'open' | 'closed';
  createdAt?: string;
};

export type PullCard = {
  number: number;
  branch: string;
  headSha: string;
  merged: boolean;
  body: string;
};

export type CheckCard = {
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | null;
  runId?: string;
};

export type LaneForge = {
  listIssues(): Promise<IssueCard[]>;
  addLabels(issue: number, labels: string[]): Promise<void>;
  removeLabels(issue: number, labels: string[]): Promise<void>;
  comment(issue: number, body: string): Promise<void>;
  listComments(issue: number): Promise<Array<{ body: string; createdAt: string }>>;
  findPull(branch: string): Promise<PullCard | null>;
  openPull(input: { branch: string; title: string; body: string }): Promise<{ number: number }>;
  checks(sha: string): Promise<CheckCard[]>;
  failedLog(runId: string): Promise<string>;
  merge(pr: number): Promise<void>;
  defaultBranch(): Promise<string>;
  defaultHead(): Promise<string>;
  createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number }>;
  diff(pr: number): Promise<string>;
};

export type LaneGit = {
  ensureWorktree(issue: number, branch: string): Promise<string>;
  head(worktree: string): Promise<string>;
  ahead(worktree: string, baseRef: string): Promise<boolean>;
  changedFiles(worktree: string, baseRef: string): Promise<string[]>;
  commitAll(worktree: string, message: string): Promise<string>;
  diff(worktree: string, baseRef: string): Promise<string>;
  pushLane(branch: string, worktree: string): Promise<void>;
  updateFromDefault(worktree: string): Promise<{ status: 'clean' | 'conflict'; head: string }>;
};

export class LaneCrashed extends Error {
  constructor() { super('lane process died'); }
}

type Step = 'continue' | 'pause' | 'stop';

export type LaneCycleDeps = {
  config: ProjectConfig;
  forge: LaneForge;
  git: LaneGit;
  spawn: ProcessSpawn;
  state: ProjectState;
  save: () => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  home?: string;
  slug?: string;
  crashAfter?: (lane: LaneState, finishedStage: string) => boolean;
  installPin?: (sha: string) => Promise<void>;
  beforeClaim?: () => Promise<void>;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
};

function hasLabel(issue: IssueCard, name: string): boolean {
  return issue.labels.includes(name);
}

function byAge(a: IssueCard, b: IssueCard): number {
  if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.number - b.number;
}

/** Exact name, or GitHub Actions matrix suffix (`check` ↔ `check (ubuntu-latest)`). */
export function matchesRequiredCheck(checkName: string, required: string): boolean {
  return checkName === required || checkName.startsWith(`${required} (`);
}

export function checksPhase(checks: CheckCard[], required: readonly string[]): 'pending' | 'red' | 'green' {
  if (!required.length) return 'green';
  for (const name of required) {
    const hits = checks.filter((check) => matchesRequiredCheck(check.name, name));
    if (!hits.length) return 'pending';
    if (hits.some((check) => check.status !== 'completed')) return 'pending';
    if (hits.some((check) => check.conclusion !== 'success')) return 'red';
  }
  return 'green';
}

function assign(lane: LaneState, issue: IssueCard, now: string): void {
  lane.issue = issue.number;
  lane.title = issue.title;
  lane.stage = 'implement';
  lane.fixRound = 0;
  lane.failedRounds = 0;
  lane.startedAt = now;
  lane.lastLog = `claimed #${issue.number}`;
  lane.alive = false;
  lane.pr = null;
  lane.head = null;
  lane.reviewedHead = null;
  lane.writerRunId = null;
  lane.reviewRunId = null;
  lane.tokens = [];
}

async function release(forge: LaneForge, lane: LaneState): Promise<void> {
  if (lane.issue != null) {
    try { await forge.removeLabels(lane.issue, ['rt:wip']); } catch { /* already gone */ }
  }
  lane.issue = null;
  lane.title = '';
  lane.stage = 'idle';
  lane.pr = null;
  lane.head = null;
  lane.alive = false;
}

async function block(forge: LaneForge, lane: LaneState, reason: string): Promise<void> {
  const issue = lane.issue;
  lane.lastLog = oneLine(reason);
  lane.stage = 'blocked';
  if (issue != null) {
    await forge.addLabels(issue, ['rt:blocked']);
    await forge.removeLabels(issue, ['rt:wip', 'rt:go']);
    await forge.comment(issue, blockedNote(reason));
  }
  lane.issue = null;
  lane.title = '';
  lane.stage = 'idle';
  lane.alive = false;
  lane.pr = null;
}

function promptFor(role: string, issue: IssueCard, extra: string): string {
  const paths = listedPaths(issue.body);
  const files = paths.length ? `Target files:\n${paths.map((p) => `- ${p}`).join('\n')}\n` : '';
  return [
    `Role: ${role}`,
    `Issue #${issue.number}`,
    issue.title,
    stripHtmlComments(issue.body),
    files,
    extra,
  ].filter(Boolean).join('\n\n');
}

async function remember(lane: LaneState, stage: string, outcome: HarnessOutcome): Promise<void> {
  lane.tokens.push({ step: stage, ...outcome.tokens });
  if (roleWrites(stage)) lane.writerRunId = outcome.result.runId;
  if (stage === 'review') lane.reviewRunId = outcome.result.runId;
}

function roleWrites(stage: string): boolean {
  return stage === 'implement' || stage === 'fix';
}

type Collected = { code: number; stdout: string; stderr: string };

function runSpawn(spawn: ProcessSpawn, command: string, args: string[], cwd: string, timeoutSec: number, env?: NodeJS.ProcessEnv): Promise<Collected> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    };
    let child: ReturnType<ProcessSpawn>;
    try {
      child = spawn(command, args, { cwd, env });
    } catch (err) {
      finish(1);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish(124);
    }, Math.max(1, timeoutSec) * 1000);
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', () => { clearTimeout(timer); finish(1); });
    child.on('close', (code) => { clearTimeout(timer); finish(code ?? 1); });
  });
}

export async function runLaneCycle(deps: LaneCycleDeps): Promise<{ restart: boolean }> {
  const runner = createLaneRunner(deps);
  await runner.resumeCrashed();

  if (deps.beforeClaim) await deps.beforeClaim();

  const pause = await applyQuota(deps, runner.nowMs, runner.log);
  const issues = await deps.forge.listIssues();
  const open = issues.filter((issue) => issue.state === 'open').sort(byAge);
  const nowIso = new Date(runner.nowMs()).toISOString();
  await adoptOrphans(deps.forge, deps.state, open, nowIso);
  if (!pause && deps.config.checkCommand) await claimFree(deps.forge, deps.state, open, nowIso, runner.log);
  else if (pause) runner.log(deps.state.pauseReason ?? 'quota pause');
  else if (!deps.config.checkCommand) runner.log('skipping claims: check command is empty');
  await runner.save();

  await runner.advanceTarget();
  return runner.checkPinUpgrade();
}

/** Claim a specific issue (or eligible open issues) onto a lane under supervisor direction. */
export async function claimLaneIssue(
  deps: LaneCycleDeps,
  options: { issue?: number; laneId?: string } = {},
): Promise<{ claimed: Array<{ laneId: string; issue: number }> }> {
  const nowMs = () => deps.now?.() ?? Date.now();
  const log = (line: string) => deps.log?.(oneLine(line));
  const nowIso = new Date(nowMs()).toISOString();
  const issues = await deps.forge.listIssues();
  const open = issues.filter((issue) => issue.state === 'open').sort(byAge);
  const claimed: Array<{ laneId: string; issue: number }> = [];

  if (options.issue != null) {
    const issue = open.find((row) => row.number === options.issue);
    if (!issue) {
      log(`claim skipped: issue #${options.issue} not open`);
      return { claimed };
    }
    const alreadyHeld = deps.state.lanes.find((lane) => lane.issue === issue.number);
    if (alreadyHeld) return { claimed };
    const target = options.laneId
      ? deps.state.lanes.find((lane) => lane.id === options.laneId && lane.issue == null)
      : deps.state.lanes.find((lane) => lane.issue == null);
    if (!target) {
      log(`claim skipped: no free lane for #${issue.number}`);
      return { claimed };
    }
    if (!hasLabel(issue, 'rt:wip')) {
      await deps.forge.addLabels(issue.number, ['rt:wip']);
      issue.labels = [...issue.labels, 'rt:wip'];
    }
    assign(target, issue, nowIso);
    claimed.push({ laneId: target.id, issue: issue.number });
    log(`lane ${target.id} claimed #${issue.number}`);
    await deps.save();
    return { claimed };
  }

  const pause = await applyQuota(deps, nowMs, log);
  await adoptOrphans(deps.forge, deps.state, open, nowIso);
  if (!pause && deps.config.checkCommand) {
    const before = new Set(deps.state.lanes.filter((l) => l.issue != null).map((l) => l.id));
    await claimFree(deps.forge, deps.state, open, nowIso, log);
    for (const lane of deps.state.lanes) {
      if (lane.issue != null && !before.has(lane.id)) {
        claimed.push({ laneId: lane.id, issue: lane.issue });
      }
    }
  } else if (pause) {
    log(deps.state.pauseReason ?? 'quota pause');
  } else if (!deps.config.checkCommand) {
    log('skipping claims: check command is empty');
  }
  await deps.save();
  return { claimed };
}

/** Advance one or all active lanes under supervisor direction, spawning worker harness sessions. */
export async function advanceLanes(
  deps: LaneCycleDeps,
  options: { laneId?: string } = {},
): Promise<{ restart: boolean }> {
  const runner = createLaneRunner(deps);
  await runner.resumeCrashed();
  await runner.advanceTarget(options.laneId);
  return runner.checkPinUpgrade();
}

/** Unblock an issue/lane or clear a project pause under supervisor direction. */
export async function unblockLaneIssue(
  deps: Pick<LaneCycleDeps, 'forge' | 'state' | 'save' | 'log'>,
  options: { issue?: number; laneId?: string; reason?: string } = {},
): Promise<void> {
  const log = (line: string) => deps.log?.(oneLine(line));
  deps.state.pauseReason = null;
  deps.state.pauseUntil = null;
  if (options.issue != null) {
    try { await deps.forge.removeLabels(options.issue, ['rt:blocked', 'rt:ask']); } catch { /* already gone */ }
    await deps.forge.addLabels(options.issue, ['rt:go']);
    if (options.reason) {
      await deps.forge.comment(options.issue, blockedNote(`unblocked: ${options.reason}`));
    }
  }
  const lane = options.laneId
    ? deps.state.lanes.find((row) => row.id === options.laneId)
    : options.issue != null
      ? deps.state.lanes.find((row) => row.issue === options.issue)
      : undefined;
  if (lane && lane.stage === 'blocked') {
    lane.stage = 'implement';
    lane.lastLog = oneLine(options.reason ?? 'unblocked by supervisor');
  }
  log(options.issue != null ? `unblocked #${options.issue}` : 'cleared project pause');
  await deps.save();
}

/** Pause a project under supervisor direction. */
export async function pauseProject(
  deps: Pick<LaneCycleDeps, 'state' | 'save' | 'log'>,
  options: { reason: string; until?: string | null },
): Promise<void> {
  const log = (line: string) => deps.log?.(oneLine(line));
  deps.state.pauseReason = oneLine(options.reason);
  deps.state.pauseUntil = options.until ?? null;
  log(`paused: ${deps.state.pauseReason}`);
  await deps.save();
}

/** Run splitter and settle timed-out asks for a project under supervisor direction. */
export async function splitProjectRequirements(
  deps: Pick<LaneCycleDeps, 'config' | 'forge' | 'spawn' | 'env' | 'now'> & { checkout: string },
): Promise<void> {
  const splitter = createHarness({
    role: deps.config.roles.splitter.harness ? deps.config.roles.splitter : deps.config.roles.implementer,
    spawn: deps.spawn,
    sensitivePaths: deps.config.sensitivePaths,
    env: deps.env,
  });
  await splitOpenRequirements({
    config: deps.config,
    forge: deps.forge,
    harness: splitter,
    worktree: deps.checkout,
  });
  await settleAsks(deps.forge, deps.now?.() ?? Date.now());
}

function createLaneRunner(deps: LaneCycleDeps) {
  const nowMs = () => deps.now?.() ?? Date.now();
  const log = (line: string) => deps.log?.(oneLine(line));
  const { config, forge, git, state } = deps;
  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    saving = saving.then(() => deps.save());
    return saving;
  };
  const excerpts = new Map<string, string>();

  const harnesses = new Map<string, HarnessAdapter>();
  const harnessFor = (role: keyof ProjectConfig['roles']) => {
    const cached = harnesses.get(role);
    if (cached) return cached;
    const created = createHarness({
      role: config.roles[role],
      spawn: deps.spawn,
      sensitivePaths: config.sensitivePaths,
      env: deps.env,
    });
    harnesses.set(role, created);
    return created;
  };

  async function resumeCrashed(): Promise<void> {
    for (const lane of state.lanes) {
      if (lane.alive) {
        lane.alive = false;
        lane.lastLog = 'resumed after lane process died';
        log(`lane ${lane.id} resumed after lane process died`);
      }
    }
    await save();
  }

  async function advanceTarget(laneId?: string): Promise<void> {
    const targets = state.lanes.filter((lane) => lane.issue != null && (!laneId || lane.id === laneId));
    await Promise.all(targets.map(async (lane) => {
      try {
        await advance(lane);
      } catch (err) {
        if (err instanceof LaneCrashed) return;
        lane.alive = false;
        lane.lastLog = oneLine(err instanceof Error ? err.message : String(err));
        log(lane.lastLog);
        await save();
      }
    }));
  }

  async function checkPinUpgrade(): Promise<{ restart: boolean }> {
    if (config.pinAfterMerge && state.pendingPin && state.lanes.every((lane) => !lane.alive) && deps.installPin) {
      const sha = state.pendingPin;
      const issue = state.pendingPinIssue;
      if (deps.home && deps.slug && issue != null) {
        await writePendingPin(deps.home, { sha, slug: deps.slug, issue });
      }
      await deps.installPin(sha);
      state.pendingPin = null;
      await save();
      log(`installed pin ${sha}`);
      return { restart: true };
    }
    return { restart: false };
  }

  return {
    nowMs,
    log,
    save,
    resumeCrashed,
    advanceTarget,
    checkPinUpgrade,
  };

  async function advance(lane: LaneState): Promise<void> {
    lane.alive = true;
    await save();
    await reconcile(lane);
    let guard = 0;
    while (lane.issue != null && guard < 32) {
      guard += 1;
      const finished = lane.stage;
      const next = await step(lane);
      await save();
      if (deps.crashAfter?.(lane, finished)) {
        lane.alive = true;
        lane.lastLog = 'lane process died';
        await save();
        throw new LaneCrashed();
      }
      if (next !== 'continue') break;
    }
    lane.alive = false;
    await save();
  }

  async function reconcile(lane: LaneState): Promise<void> {
    if (lane.issue == null) return;
    const issue = (await forge.listIssues()).find((row) => row.number === lane.issue);
    if (!issue || issue.state === 'closed') {
      await release(forge, lane);
      return;
    }
    const branch = laneBranch(lane.issue);
    const pr = await forge.findPull(branch);
    if (pr?.merged) {
      await release(forge, lane);
      return;
    }
    if (pr) {
      lane.pr = pr.number;
      lane.head = pr.headSha;
      const phase = checksPhase(await forge.checks(pr.headSha), config.requiredChecks);
      if (phase === 'pending') { lane.stage = 'ci-wait'; return; }
      if (phase === 'red') {
        if (lane.fixRound >= config.maxFixRounds) {
          await block(forge, lane, 'CI stayed red after 3 fixer rounds');
          return;
        }
        lane.stage = 'fix';
        return;
      }
      lane.stage = lane.reviewedHead === pr.headSha ? 'merge' : 'review';
      return;
    }
    const base = await forge.defaultBranch();
    const worktree = await git.ensureWorktree(lane.issue, branch);
    const ahead = await git.ahead(worktree, `origin/${base}`);
    if (ahead && (lane.stage === 'implement' || lane.stage === 'idle')) lane.stage = 'local-check';
    else if (lane.stage === 'idle') lane.stage = 'implement';
  }

  async function step(lane: LaneState): Promise<Step> {
    if (lane.stage === 'implement') return implement(lane);
    if (lane.stage === 'local-check') return localCheck(lane);
    if (lane.stage === 'pr') return openPr(lane);
    if (lane.stage === 'review') return review(lane);
    if (lane.stage === 'merge') return merge(lane);
    if (lane.stage === 'fix' && lane.fixRound > 0) return fix(lane);
    return ciWait(lane);
  }

  async function worktreeFor(lane: LaneState): Promise<string> {
    return git.ensureWorktree(lane.issue as number, laneBranch(lane.issue as number));
  }

  async function implement(lane: LaneState): Promise<Step> {
    const issue = await needIssue(lane);
    if (!issue) return 'stop';
    const worktree = await worktreeFor(lane);
    const outcome = await runWithPolicy(harnessFor('implementer'), {
      role: 'implementer',
      prompt: promptFor('implementer', issue, 'Implement the issue in this worktree. Commit on the current branch. Do not push.'),
      worktree,
      write: true,
      model: config.roles.implementer.model,
      effort: config.roles.implementer.effort,
      timeoutSec: config.checkTimeoutSec,
    }, { fallbackModel: config.fallbackModel, escalationModel: config.escalationModel, failedRounds: lane.failedRounds });
    await remember(lane, 'implement', outcome);
    if (outcome.result.status !== 'ok') {
      lane.failedRounds += 1;
      lane.lastLog = oneLine(`implementer ${outcome.result.status}`);
      if (lane.failedRounds >= config.maxFixRounds) {
        await block(forge, lane, 'implementer failed after the retry budget');
        return 'stop';
      }
      return 'pause';
    }
    const base = await forge.defaultBranch();
    lane.head = await git.commitAll(worktree, `rt: ${issue.title}`.slice(0, 72));
    lane.lastLog = `implemented #${issue.number}`;
    lane.stage = (await git.ahead(worktree, `origin/${base}`)) ? 'local-check' : 'implement';
    if (lane.stage === 'implement') {
      await block(forge, lane, 'implementer produced no commit');
      return 'stop';
    }
    return 'continue';
  }

  async function localCheck(lane: LaneState): Promise<Step> {
    const worktree = await worktreeFor(lane);
    const base = await forge.defaultBranch();
    const files = await git.changedFiles(worktree, `origin/${base}`);
    const tests = files.filter(isTestPath);
    const timeout = config.checkTimeoutSec;
    if (tests.length) {
      const run = await runSpawn(deps.spawn, deps.execPath ?? process.execPath, ['--test', ...tests], worktree, timeout, deps.env);
      if (run.code !== 0) return failCheck(lane, `local tests failed\n${run.stdout}\n${run.stderr}`);
    }
    if (config.checkCommand) {
      const run = await runSpawn(deps.spawn, 'sh', ['-c', config.checkCommand], worktree, timeout, deps.env);
      if (run.code !== 0) return failCheck(lane, `check command failed\n${run.stdout}\n${run.stderr}`);
    }
    lane.lastLog = 'local check passed';
    lane.stage = 'pr';
    return 'continue';
  }

  async function failCheck(lane: LaneState, output: string): Promise<Step> {
    excerpts.set(lane.id, output);
    if (lane.fixRound >= config.maxFixRounds) {
      await block(forge, lane, 'local check stayed red');
      return 'stop';
    }
    lane.fixRound += 1;
    lane.failedRounds = lane.fixRound - 1;
    lane.stage = 'fix';
    lane.lastLog = 'local check failed';
    return 'continue';
  }

  async function openPr(lane: LaneState): Promise<Step> {
    const issue = await needIssue(lane);
    if (!issue) return 'stop';
    const branch = laneBranch(issue.number);
    const base = await forge.defaultBranch();
    assertLanePush(branch, base);
    const worktree = await worktreeFor(lane);
    const diff = await git.diff(worktree, `origin/${base}`);
    if (diffHasSecret(diff)) {
      excerpts.set(lane.id, 'secret scan refused the diff');
      if (lane.fixRound >= config.maxFixRounds) {
        await block(forge, lane, 'secret scan refused the diff');
        return 'stop';
      }
      lane.fixRound += 1;
      lane.failedRounds = lane.fixRound - 1;
      lane.stage = 'fix';
      lane.lastLog = 'secret scan refused the diff';
      return 'continue';
    }
    await git.pushLane(branch, worktree);
    lane.head = await git.head(worktree);
    let pr = await forge.findPull(branch);
    if (!pr) {
      const opened = await forge.openPull({ branch, title: issue.title, body: pullRequestBody(issue.number) });
      pr = await forge.findPull(branch);
      lane.pr = opened.number;
    } else {
      lane.pr = pr.number;
    }
    if (pr?.headSha) lane.head = pr.headSha;
    lane.stage = 'ci-wait';
    lane.lastLog = `opened pull request for #${issue.number}`;
    return 'continue';
  }

  async function ciWait(lane: LaneState): Promise<Step> {
    if (!lane.head) {
      lane.stage = 'pr';
      return 'continue';
    }
    const checks = await forge.checks(lane.head);
    const phase = checksPhase(checks, config.requiredChecks);
    if (phase === 'pending') {
      lane.stage = 'ci-wait';
      lane.lastLog = 'waiting for CI';
      return 'pause';
    }
    if (phase === 'red') {
      const logs: string[] = [];
      for (const check of checks) {
        if (check.status === 'completed' && check.conclusion !== 'success' && check.runId) {
          logs.push(await forge.failedLog(check.runId));
        }
      }
      excerpts.set(lane.id, logs.join('\n') || 'required CI failed');
      if (lane.fixRound >= config.maxFixRounds) {
        await block(forge, lane, 'CI stayed red after 3 fixer rounds');
        return 'stop';
      }
      lane.fixRound += 1;
      lane.failedRounds = lane.fixRound - 1;
      lane.stage = 'fix';
      lane.lastLog = `CI red, fixer round ${lane.fixRound}`;
      return 'continue';
    }
    lane.stage = lane.reviewedHead === lane.head ? 'merge' : 'review';
    lane.lastLog = 'CI green';
    return 'continue';
  }

  async function fix(lane: LaneState): Promise<Step> {
    const issue = await needIssue(lane);
    if (!issue) return 'stop';
    const worktree = await worktreeFor(lane);
    const excerpt = redactDiff(excerpts.get(lane.id) ?? '', config.sensitivePaths);
    const outcome = await runWithPolicy(harnessFor('fixer'), {
      role: 'fixer',
      prompt: promptFor('fixer', issue, `Fix the failure below. Commit on the current branch. Do not push.\n\n${excerpt}`),
      worktree,
      write: true,
      model: config.roles.fixer.model,
      effort: config.roles.fixer.effort,
      timeoutSec: config.checkTimeoutSec,
    }, { fallbackModel: config.fallbackModel, escalationModel: config.escalationModel, failedRounds: lane.failedRounds });
    await remember(lane, 'fix', outcome);
    if (outcome.result.status !== 'ok') {
      await block(forge, lane, 'fixer failed');
      return 'stop';
    }
    lane.head = await git.commitAll(worktree, `rt: fix #${issue.number} round ${lane.fixRound}`.slice(0, 72));
    lane.reviewedHead = null;
    lane.stage = 'local-check';
    lane.lastLog = `fixer round ${lane.fixRound} committed`;
    return 'continue';
  }

  async function review(lane: LaneState): Promise<Step> {
    const issue = await needIssue(lane);
    if (!issue || lane.pr == null) return 'stop';
    const diff = redactDiff(await forge.diff(lane.pr), config.sensitivePaths);
    const outcome = await runWithPolicy(harnessFor('reviewer'), {
      role: 'reviewer',
      prompt: promptFor('reviewer', issue, `Review this diff. Reply with verdict pass or reject.\n\n${diff}`),
      worktree: await worktreeFor(lane),
      write: false,
      model: config.roles.reviewer.model,
      effort: config.roles.reviewer.effort,
      timeoutSec: config.checkTimeoutSec,
    }, { fallbackModel: config.fallbackModel, escalationModel: config.escalationModel, failedRounds: lane.failedRounds });
    await remember(lane, 'review', outcome);
    if (outcome.result.status !== 'ok' || outcome.result.verdict === 'block') {
      await block(forge, lane, outcome.result.verdict === 'block' ? 'reviewer blocked' : 'reviewer failed');
      return 'stop';
    }
    if (outcome.result.verdict !== 'pass' || (lane.writerRunId && outcome.result.runId === lane.writerRunId)) {
      excerpts.set(lane.id, outcome.result.evidence.join('\n') || 'review rejected');
      if (lane.fixRound >= config.maxFixRounds) {
        await block(forge, lane, 'review rejected after 3 fixer rounds');
        return 'stop';
      }
      lane.fixRound += 1;
      lane.failedRounds = lane.fixRound - 1;
      lane.stage = 'fix';
      lane.lastLog = 'review rejected';
      return 'continue';
    }
    lane.reviewedHead = lane.head;
    lane.stage = 'merge';
    lane.lastLog = 'review passed';
    return 'continue';
  }

  async function merge(lane: LaneState): Promise<Step> {
    if (lane.issue == null || lane.pr == null) return 'stop';
    const branch = laneBranch(lane.issue);
    const base = await forge.defaultBranch();
    assertLanePush(branch, base);
    const worktree = await worktreeFor(lane);
    const before = await git.head(worktree);
    const updated = await git.updateFromDefault(worktree);
    if (updated.status === 'conflict') {
      excerpts.set(lane.id, 'merge from the default branch conflicted');
      if (lane.fixRound >= config.maxFixRounds) {
        await block(forge, lane, 'update from the default branch conflicted');
        return 'stop';
      }
      lane.fixRound += 1;
      lane.failedRounds = lane.fixRound - 1;
      lane.stage = 'fix';
      lane.lastLog = 'conflict with default branch';
      return 'continue';
    }
    if (updated.head !== before) {
      await git.pushLane(branch, worktree);
      lane.head = updated.head;
      lane.reviewedHead = null;
      lane.stage = 'ci-wait';
      lane.lastLog = 'updated from default branch';
      return 'continue';
    }
    const issue = lane.issue;
    await forge.merge(lane.pr);
    lane.lastLog = `merged #${issue}`;
    if (config.pinAfterMerge) {
      state.pendingPin = await forge.defaultHead();
      state.pendingPinIssue = issue;
    }
    await release(forge, lane);
    return 'stop';
  }

  async function needIssue(lane: LaneState): Promise<IssueCard | null> {
    if (lane.issue == null) return null;
    const issue = (await forge.listIssues()).find((row) => row.number === lane.issue);
    if (!issue || issue.state === 'closed') {
      await release(forge, lane);
      return null;
    }
    return issue;
  }
}

async function applyQuota(deps: LaneCycleDeps, nowMs: () => number, log: (line: string) => void): Promise<boolean> {
  const { config, state } = deps;
  const now = nowMs();
  if (state.pauseUntil && Date.parse(state.pauseUntil) > now) return true;
  const cacheMs = 5 * 60 * 1000;
  const fresh = state.usageCheckedAt && now - Date.parse(state.usageCheckedAt) < cacheMs;
  let probe = fresh ? state.usageCache : null;
  if (!fresh) {
    try {
      const adapter = createHarness({
        role: config.roles.implementer,
        spawn: deps.spawn,
        sensitivePaths: config.sensitivePaths,
        env: deps.env,
      });
      probe = adapter.usage ? await adapter.usage() : null;
    } catch (err) {
      const reason = `usage probe failed: ${err instanceof Error ? err.message : String(err)}`;
      state.pauseReason = reason;
      state.usageCheckedAt = new Date(now).toISOString();
      log(reason);
      return true;
    }
    state.usageCache = probe;
    state.usageCheckedAt = new Date(now).toISOString();
  }
  if (!probe) {
    state.pauseReason = null;
    state.pauseUntil = null;
    return false;
  }
  const decision = quotaDecision(probe, { fiveHourMin: config.quotaFiveHourMin, weeklyMin: config.quotaWeeklyMin }, now);
  if (!decision.pause) {
    state.pauseReason = null;
    state.pauseUntil = null;
    return false;
  }
  const reason = `quota pause: ${decision.reason}`;
  if (state.pauseReason !== reason) log(reason);
  state.pauseReason = reason;
  state.pauseUntil = decision.until;
  return true;
}

async function adoptOrphans(forge: LaneForge, state: ProjectState, issues: IssueCard[], now: string): Promise<void> {
  const held = new Set(state.lanes.map((lane) => lane.issue).filter((issue): issue is number => issue != null));
  for (const issue of issues) {
    if (!hasLabel(issue, 'rt:wip') || !hasLabel(issue, 'rt:go')) continue;
    if (hasLabel(issue, 'rt:blocked') || hasLabel(issue, 'rt:ask') || hasLabel(issue, 'rt:requirement')) continue;
    if (held.has(issue.number)) continue;
    const free = state.lanes.find((lane) => lane.issue == null);
    if (!free) return;
    assign(free, issue, now);
    free.lastLog = `resumed #${issue.number} from rt:wip`;
    held.add(issue.number);
  }
}

async function claimFree(
  forge: LaneForge,
  state: ProjectState,
  issues: IssueCard[],
  now: string,
  log: (line: string) => void,
): Promise<void> {
  const held = new Set(state.lanes.map((lane) => lane.issue).filter((issue): issue is number => issue != null));
  for (const issue of issues) {
    if (!hasLabel(issue, 'rt:go')) continue;
    if (hasLabel(issue, 'rt:blocked') || hasLabel(issue, 'rt:ask') || hasLabel(issue, 'rt:requirement')) continue;
    if (held.has(issue.number)) continue;
    if (hasLabel(issue, 'rt:wip')) continue;
    const free = state.lanes.find((lane) => lane.issue == null);
    if (!free) return;
    await forge.addLabels(issue.number, ['rt:wip']);
    issue.labels = [...issue.labels, 'rt:wip'];
    assign(free, issue, now);
    held.add(issue.number);
    log(`lane ${free.id} claimed #${issue.number}`);
  }
}

/** Run one supervisor-directed project cycle: split open requirements, settle timed-out asks, and advance lanes. */
export async function runProjectCycle(deps: LaneCycleDeps & { checkout: string }): Promise<{ restart: boolean }> {
  const prior = deps.beforeClaim;
  return runLaneCycle({
    ...deps,
    beforeClaim: async () => {
      await splitProjectRequirements(deps);
      if (prior) await prior();
    },
  });
}
