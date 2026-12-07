/** Merge tiers, action journal, and idempotent squash — D9. */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { issueBranchName, type Settings } from './pipeline.ts';
import {
  implementerRunId,
  reviewJournalId,
  reviewPassesMergeGate,
} from './pipeline.ts';
import { mergeTier, type ForgeClient } from './intake.ts';
import { openInbox, type InboxRow } from './inbox.ts';

export const ACTIONS_FILE = 'actions.jsonl';

export type MergeTierName = 'auto-silent' | 'auto-notify' | 'approve-first';

export interface ForgePullRequest {
  number: number;
  headSha: string;
  headRef: string;
  draft: boolean;
  merged: boolean;
  body: string;
}

export interface ForgeCheckRun {
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | null;
}

export interface CompletionForge extends ForgeClient {
  getPullRequest(number: number): Promise<ForgePullRequest | null>;
  listPullRequestFiles(number: number): Promise<string[]>;
  listCheckRuns(headSha: string): Promise<ForgeCheckRun[]>;
  isDefaultBranchGreen(): Promise<boolean>;
  isPullRequestMerged(number: number): Promise<boolean>;
  squashMerge(number: number): Promise<void>;
  fileExistsOnDefaultBranch(path: string): Promise<boolean>;
}

export type SecretScan = (paths: readonly string[]) => Promise<boolean>;

export interface CompletionDeps {
  workspace: string;
  settings: Settings;
  forge: CompletionForge;
  scanSecrets: SecretScan;
  enqueueComment?(issue: number, body: string): Promise<void>;
  enqueueNotice?(issue: number, body: string): Promise<void>;
}

type ActionLine =
  | { type: 'row'; id: string; kind: string; body: Record<string, unknown>; at: number }
  | { type: 'state'; id: string; state: string; at: number };

function actionsPath(root: string): string {
  return join(root, '.roundtable', 'state', ACTIONS_FILE);
}

export function openActions(root: string) {
  const file = actionsPath(root);
  const rows = new Map<string, { id: string; kind: string; body: Record<string, unknown> }>();
  const states = new Map<string, string>();

  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      const rec = JSON.parse(line) as ActionLine;
      if (rec.type === 'row') rows.set(rec.id, { id: rec.id, kind: rec.kind, body: rec.body });
      else states.set(rec.id, rec.state);
    }
  }

  const appendLine = (record: ActionLine) => {
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };

  return {
    row: (id: string) => rows.get(id),
    state: (id: string) => states.get(id),
    append(row: { id: string; kind: string; body: Record<string, unknown> }): boolean {
      if (rows.has(row.id)) return false;
      appendLine({ type: 'row', ...row, at: Date.now() });
      rows.set(row.id, row);
      return true;
    },
    setState(id: string, state: string) {
      if (states.get(id) === state) return;
      appendLine({ type: 'state', id, state, at: Date.now() });
      states.set(id, state);
    },
    path: file,
  };
}

function globMatches(pattern: string, filePath: string): boolean {
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return filePath === prefix || filePath.startsWith(`${prefix}/`);
  }
  if (pattern === '**/*.test.*') {
    const base = filePath.split('/').pop() ?? filePath;
    return base.includes('.test.');
  }
  if (pattern === '**/*.spec.*') {
    const base = filePath.split('/').pop() ?? filePath;
    return base.includes('.spec.');
  }
  return filePath === pattern;
}

function testGlobMatches(filePath: string, globs: readonly string[]): boolean {
  return globs.some((g) => globMatches(g, filePath));
}

export async function completionTier(
  changedPaths: readonly string[],
  settings: Settings,
  existsOnBase: (path: string) => Promise<boolean>,
): Promise<MergeTierName> {
  const pathTier = mergeTier(changedPaths, settings);
  if (pathTier === 'approve-first') return 'approve-first';
  for (const filePath of changedPaths) {
    if (!testGlobMatches(filePath, settings.merge.testGlobs)) continue;
    if (await existsOnBase(filePath)) return 'approve-first';
  }
  return 'auto-silent';
}

function closesIssue(body: string, issueNumber: number): boolean {
  return new RegExp(`closes\\s+#${issueNumber}\\b`, 'i').test(body);
}

function requiredChecksPass(checks: ForgeCheckRun[], e2eName: string): boolean {
  if (checks.length === 0) return false;
  const names = checks.map((c) => c.name);
  if (!names.includes(e2eName)) return false;
  return checks.every(
    (c) => c.status === 'completed' && c.conclusion === 'success',
  );
}

export type MergeGateInput = {
  issueNumber: number;
  branch: string;
  pr: ForgePullRequest;
  changedPaths: readonly string[];
  checks: ForgeCheckRun[];
  defaultGreen: boolean;
  secretsClean: boolean;
  reviewRow: InboxRow | undefined;
  implementerId: string | null;
  fixerId: string | null;
  tier: MergeTierName;
  e2eCheckName: string;
};

export function mergeGatesPass(input: MergeGateInput): boolean {
  const {
    issueNumber, branch, pr, checks, defaultGreen, secretsClean,
    reviewRow, implementerId, fixerId, tier, e2eCheckName,
  } = input;
  if (pr.draft || pr.merged || pr.headRef !== branch) return false;
  if (!closesIssue(pr.body, issueNumber)) return false;
  if (!requiredChecksPass(checks, e2eCheckName)) return false;
  if (!defaultGreen) return false;
  if (!secretsClean) return false;
  if (!reviewPassesMergeGate(reviewRow, implementerId, fixerId)) return false;
  if (tier !== 'auto-silent' && tier !== 'auto-notify') return false;
  return true;
}

export function mergeJournalId(head: string): string {
  return `merge:${head}`;
}

const APPROVE_COMMENT =
  'Roundtable: this change needs owner approval before merge. The claim slot is released for the next issue.';

async function readMergeSnapshot(
  deps: CompletionDeps,
  issueNumber: number,
): Promise<MergeGateInput | null> {
  const branch = issueBranchName(issueNumber);
  const found = await deps.forge.findPullRequestForBranch(branch);
  if (!found) return null;
  const pr = await deps.forge.getPullRequest(found.number);
  if (!pr) return null;
  const head = pr.headSha;
  const changedPaths = await deps.forge.listPullRequestFiles(pr.number);
  const checks = await deps.forge.listCheckRuns(head);
  const defaultGreen = await deps.forge.isDefaultBranchGreen();
  const secretsClean = await deps.scanSecrets(changedPaths);
  const inbox = openInbox(deps.workspace);
  const reviewRow = inbox.row(reviewJournalId(head));
  const tier = await completionTier(
    changedPaths,
    deps.settings,
    (path) => deps.forge.fileExistsOnDefaultBranch(path),
  );
  const fixerRun = inbox.row(`fixer:run:${issueNumber}`);
  const fixerId = typeof fixerRun?.body?.runId === 'string' ? fixerRun.body.runId : null;
  return {
    issueNumber,
    branch,
    pr,
    changedPaths,
    checks,
    defaultGreen,
    secretsClean,
    reviewRow,
    implementerId: implementerRunId(inbox, issueNumber),
    fixerId,
    tier,
    e2eCheckName: deps.settings.e2e.checkName,
  };
}

function releaseClaim(workspace: string, issueNumber: number): void {
  const inbox = openInbox(workspace);
  const claimId = `claim:issue:${issueNumber}`;
  if (inbox.row(claimId) && !inbox.applied(claimId)) inbox.markApplied(claimId);
}

export type CompletionOutcome = 'merged' | 'approve-first' | 'refused';

export async function runCompletionMerge(
  deps: CompletionDeps,
  issueNumber: number,
): Promise<CompletionOutcome> {
  const snapshot = await readMergeSnapshot(deps, issueNumber);
  if (!snapshot) return 'refused';

  if (snapshot.tier === 'approve-first') {
    const notify = deps.enqueueComment ?? ((n, b) => deps.forge.addComment(n, b));
    await notify(issueNumber, APPROVE_COMMENT);
    releaseClaim(deps.workspace, issueNumber);
    return 'approve-first';
  }

  const actions = openActions(deps.workspace);
  const mergeId = mergeJournalId(snapshot.pr.headSha);
  const mergeRow = actions.row(mergeId);
  const pendingMerge = !(await deps.forge.isPullRequestMerged(snapshot.pr.number));

  if (pendingMerge && !mergeGatesPass(snapshot)) return 'refused';
  if (!pendingMerge && !mergeRow) return 'refused';

  if (pendingMerge) {
    const fresh = await readMergeSnapshot(deps, issueNumber);
    if (!fresh || !mergeGatesPass(fresh)) return 'refused';
    if (!actions.row(mergeId)) {
      actions.append({
        id: mergeId,
        kind: 'merge',
        body: {
          issue: issueNumber,
          head: fresh.pr.headSha,
          pull: fresh.pr.number,
          tier: fresh.tier,
        },
      });
    }
    const again = await readMergeSnapshot(deps, issueNumber);
    if (!again || !mergeGatesPass(again)) return 'refused';
    if (!(await deps.forge.isPullRequestMerged(again.pr.number))) {
      await deps.forge.squashMerge(again.pr.number);
    }
  }

  const recorded = actions.row(mergeId);
  const tier = (typeof recorded?.body?.tier === 'string'
    ? recorded.body.tier
    : snapshot.tier) as MergeTierName;
  if (tier === 'auto-notify') {
    if (actions.state(mergeId) !== 'executed_pending_confirmation') {
      actions.setState(mergeId, 'executed_pending_confirmation');
      const notice = deps.enqueueNotice ?? ((n, b) => deps.forge.addComment(n, b));
      await notice(issueNumber, 'Roundtable: merge completed; pending owner confirmation.');
    }
  } else if (actions.state(mergeId) !== 'settled') {
    actions.setState(mergeId, 'settled');
  }
  releaseClaim(deps.workspace, issueNumber);
  return 'merged';
}