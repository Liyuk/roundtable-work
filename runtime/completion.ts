/** Merge tiers, action journal, and idempotent squash — D9. */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { issueBranchName, type Settings } from './pipeline.ts';
import {
  implementerRunId,
  reviewJournalId,
  reviewPassesMergeGate,
} from './pipeline.ts';
import { defaultBranchPhase as intakeDefaultBranchPhase, mergeTier, type ForgeClient } from './intake.ts';
import { openInbox, readJsonlJournal, type InboxRow } from './inbox.ts';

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
  runId?: string;
}

export interface CompletionForge extends ForgeClient {
  getPullRequest(number: number): Promise<ForgePullRequest | null>;
  getPullRequestDiff(number: number): Promise<string>;
  listPullRequestFiles(number: number): Promise<string[]>;
  listCheckRuns(headSha: string): Promise<ForgeCheckRun[]>;
  listDefaultBranchCheckRuns(): Promise<ForgeCheckRun[]>;
  isDefaultBranchGreen(): Promise<boolean>;
  isPullRequestMerged(number: number): Promise<boolean>;
  squashMerge(number: number, expectedHead: string): Promise<void>;
  fileExistsOnDefaultBranch(path: string): Promise<boolean>;
  defaultBranchContains(commit: string): Promise<boolean>;
  getSquashCommitSha(pull: number, head: string): Promise<string | null>;
  prepareRevertBranch(mergeSha: string): Promise<{ branch: string; headSha: string }>;
  rerunWorkflowRun(runId: string): Promise<void>;
}

export type SecretScanInput = { paths: readonly string[]; diff: string };
export type SecretScan = (input: SecretScanInput) => Promise<boolean>;

export interface CompletionDeps {
  workspace: string;
  settings: Settings;
  forge: CompletionForge;
  scanSecrets: SecretScan;
  requirementIssue?: number;
  enqueueComment?(issue: number, body: string): Promise<void>;
  enqueueNotice?(issue: number, body: string): Promise<void>;
}

type ActionLine =
  | { type: 'row'; id: string; kind: string; body: Record<string, unknown>; at: number }
  | { type: 'state'; id: string; state: string; at: number };

function actionsPath(root: string): string {
  return join(root, '.roundtable', 'state', ACTIONS_FILE);
}

function parseActionLine(slice: Buffer): ActionLine {
  const line = JSON.parse(slice.toString('utf8')) as ActionLine;
  if (line.type !== 'row' && line.type !== 'state') {
    throw new TypeError(`unknown action record type: ${(line as { type?: string }).type}`);
  }
  return line;
}

export function openActions(root: string) {
  const file = actionsPath(root);
  const rows = new Map<string, { id: string; kind: string; body: Record<string, unknown> }>();
  const states = new Map<string, string>();

  for (const line of readJsonlJournal(file, parseActionLine)) {
    if (line.type === 'row') rows.set(line.id, { id: line.id, kind: line.kind, body: line.body });
    else states.set(line.id, line.state);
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
    rows: () => [...rows.values()],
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

export function mergeRequiredCheckNames(settings: Settings): string[] {
  const names = [...settings.merge.requiredChecks];
  const e2e = settings.e2e.checkName;
  if (!names.includes(e2e)) names.push(e2e);
  return names;
}

export { type DefaultBranchPhase, defaultBranchPhase } from './intake.ts';

export function requiredChecksPass(checks: ForgeCheckRun[], required: readonly string[]): boolean {
  const byName = new Map(checks.map((c) => [c.name, c]));
  for (const name of required) {
    const run = byName.get(name);
    if (!run || run.status !== 'completed' || run.conclusion !== 'success') return false;
  }
  for (const run of checks) {
    if (required.includes(run.name)) continue;
    if (run.status === 'completed' && run.conclusion === 'failure') return false;
  }
  return true;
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
  requiredChecks: readonly string[];
};

export function mergeGatesPass(input: MergeGateInput): boolean {
  const {
    issueNumber, branch, pr, checks, defaultGreen, secretsClean,
    reviewRow, implementerId, fixerId, tier, requiredChecks,
  } = input;
  if (pr.draft || pr.merged || pr.headRef !== branch) return false;
  if (!closesIssue(pr.body, issueNumber)) return false;
  if (!requiredChecksPass(checks, requiredChecks)) return false;
  if (!defaultGreen) return false;
  if (!secretsClean) return false;
  if (!reviewPassesMergeGate(reviewRow, implementerId, fixerId)) return false;
  if (tier !== 'auto-silent' && tier !== 'auto-notify') return false;
  return true;
}

export function mergeJournalId(head: string): string {
  return `merge:${head}`;
}

export function approveJournalId(head: string): string {
  return `approve:${head}`;
}

export function revertJournalId(mergeSha: string): string {
  return `revert:${mergeSha}`;
}

export function mergeShaJournalId(head: string): string {
  return `merge_sha:${head}`;
}

export function rerunJournalId(runId: string): string {
  return `rerun:${runId}`;
}

export function redIncidentId(mergeSha: string): string {
  return `red_incident:${mergeSha}`;
}

function settleOpenRedIncidents(actions: ReturnType<typeof openActions>): void {
  for (const row of actions.rows()) {
    if (row.kind !== 'red_incident') continue;
    if (actions.state(row.id) === 'settled') continue;
    actions.setState(row.id, 'settled');
  }
}

function openRedIncident(
  actions: ReturnType<typeof openActions>,
  mergeSha: string,
): void {
  const id = redIncidentId(mergeSha);
  if (!actions.row(id)) {
    actions.append({ id, kind: 'red_incident', body: { mergeSha } });
  }
}

async function unhealedIncidentQuestion(
  deps: CompletionDeps,
  actions: ReturnType<typeof openActions>,
  phase: 'green' | 'pending' | 'red',
): Promise<RedBranchOutcome | null> {
  if (phase !== 'red') return null;
  for (const row of actions.rows()) {
    if (row.kind !== 'red_incident' || actions.state(row.id) === 'settled') continue;
    const mergeSha = row.body.mergeSha;
    if (typeof mergeSha !== 'string') continue;
    const revId = revertJournalId(mergeSha);
    if (actions.state(revId) !== 'settled') continue;
    await postQuestionOnce(
      deps,
      'question:red-default-after-revert',
      'revert_did_not_heal',
      QUESTION_REVERT_UNHEALED,
    );
    return 'question';
  }
  return null;
}

const QUESTION_RED_DEFAULT =
  'Roundtable: the default branch is red and no squash commit recorded by this process is on the branch. Owner input is required.';

const QUESTION_REVERT_UNHEALED =
  'Roundtable: the revert pull request merged but the default branch is still red. No further reverts will run until owner input.';

const APPROVE_COMMENT =
  'Roundtable: this change needs owner approval before merge. The claim slot is released for the next issue.';

async function secretsClean(
  deps: CompletionDeps,
  prNumber: number,
  paths: readonly string[],
): Promise<boolean> {
  try {
    const diff = await deps.forge.getPullRequestDiff(prNumber);
    return await deps.scanSecrets({ paths, diff });
  } catch {
    return false;
  }
}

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
    secretsClean: await secretsClean(deps, pr.number, changedPaths),
    reviewRow,
    implementerId: implementerRunId(inbox, issueNumber),
    fixerId,
    tier,
    requiredChecks: mergeRequiredCheckNames(deps.settings),
  };
}

function releaseClaim(workspace: string, issueNumber: number): void {
  const inbox = openInbox(workspace);
  const claimId = `claim:issue:${issueNumber}`;
  if (inbox.row(claimId) && !inbox.applied(claimId)) inbox.markApplied(claimId);
}

async function squashIfHeadMatches(
  forge: CompletionForge,
  prNumber: number,
  expectedHead: string,
): Promise<boolean> {
  const live = await forge.getPullRequest(prNumber);
  if (!live || live.headSha !== expectedHead) return false;
  await forge.squashMerge(prNumber, expectedHead);
  return true;
}

export type CompletionOutcome = 'merged' | 'approve-first' | 'refused';

export async function runCompletionMerge(
  deps: CompletionDeps,
  issueNumber: number,
): Promise<CompletionOutcome> {
  // Refuse only on a red default branch; pending required checks still gate merge via mergeGatesPass.
  const branchChecks = await deps.forge.listDefaultBranchCheckRuns();
  if (intakeDefaultBranchPhase(branchChecks, mergeRequiredCheckNames(deps.settings)) === 'red') {
    return 'refused';
  }
  const snapshot = await readMergeSnapshot(deps, issueNumber);
  if (!snapshot) return 'refused';

  const actions = openActions(deps.workspace);

  if (snapshot.tier === 'approve-first') {
    const approveId = approveJournalId(snapshot.pr.headSha);
    if (!actions.row(approveId)) {
      actions.append({
        id: approveId,
        kind: 'approve',
        body: { issue: issueNumber, head: snapshot.pr.headSha },
      });
      const notify = deps.enqueueComment ?? ((n, b) => deps.forge.addComment(n, b));
      await notify(issueNumber, APPROVE_COMMENT);
    }
    releaseClaim(deps.workspace, issueNumber);
    return 'approve-first';
  }

  const mergeId = mergeJournalId(snapshot.pr.headSha);
  const mergeRow = actions.row(mergeId);
  const pendingMerge = !(await deps.forge.isPullRequestMerged(snapshot.pr.number));

  if (pendingMerge && !mergeGatesPass(snapshot)) return 'refused';
  if (!pendingMerge && !mergeRow) return 'refused';

  if (pendingMerge) {
    const fresh = await readMergeSnapshot(deps, issueNumber);
    if (!fresh || !mergeGatesPass(fresh)) return 'refused';
    const head = fresh.pr.headSha;
    if (!actions.row(mergeId)) {
      actions.append({
        id: mergeId,
        kind: 'merge',
        body: { issue: issueNumber, head, pull: fresh.pr.number, tier: fresh.tier },
      });
    }
    const again = await readMergeSnapshot(deps, issueNumber);
    if (!again || !mergeGatesPass(again)) return 'refused';
    if (!(await deps.forge.isPullRequestMerged(again.pr.number))) {
      const ok = await squashIfHeadMatches(deps.forge, again.pr.number, again.pr.headSha);
      if (!ok) return 'refused';
      await recordSquashSha(deps, actions, head, again.pr.number);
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

async function recordSquashSha(
  deps: CompletionDeps,
  actions: ReturnType<typeof openActions>,
  head: string,
  pull: number,
): Promise<void> {
  const mergeSha = await deps.forge.getSquashCommitSha(pull, head);
  if (!mergeSha || actions.row(mergeShaJournalId(head))) return;
  actions.append({
    id: mergeShaJournalId(head),
    kind: 'merge_sha',
    body: { head, mergeSha, pull },
  });
}

export function isCancelledOnlyRed(
  checks: ForgeCheckRun[],
  required: readonly string[],
): boolean {
  if (required.length === 0) return false;
  const byName = new Map(checks.map((c) => [c.name, c]));
  for (const name of required) {
    const run = byName.get(name);
    if (!run || run.status !== 'completed' || run.conclusion !== 'cancelled') return false;
  }
  for (const run of checks) {
    if (required.includes(run.name)) continue;
    if (run.status === 'completed' && run.conclusion === 'failure') return false;
  }
  return true;
}

type AttributedMerge = {
  head: string;
  mergeSha: string;
  pull: number;
  issue: number;
};

async function findLatestAttributedMerge(
  actions: ReturnType<typeof openActions>,
  forge: CompletionForge,
): Promise<AttributedMerge | null> {
  const shaRows = actions.rows().filter((row) => row.kind === 'merge_sha');
  for (let i = shaRows.length - 1; i >= 0; i -= 1) {
    const shaRow = shaRows[i];
    const head = shaRow.body.head;
    const mergeSha = shaRow.body.mergeSha;
    const pull = shaRow.body.pull;
    if (typeof head !== 'string' || typeof mergeSha !== 'string' || typeof pull !== 'number') {
      continue;
    }
    if (!(await forge.defaultBranchContains(mergeSha))) continue;
    const mergeRow = actions.row(mergeJournalId(head));
    const issue = mergeRow?.body?.issue;
    if (typeof issue !== 'number') continue;
    return { head, mergeSha, pull, issue };
  }
  return null;
}

function releaseRevertClaims(workspace: string): void {
  const inbox = openInbox(workspace);
  for (const row of inbox.rows()) {
    if (row.kind === 'claim' && row.id.startsWith('claim:revert:') && !inbox.applied(row.id)) {
      inbox.markApplied(row.id);
    }
  }
}

async function postQuestionOnce(
  deps: CompletionDeps,
  id: string,
  reason: string,
  body: string,
): Promise<void> {
  const inbox = openInbox(deps.workspace);
  if (inbox.row(id)) return;
  inbox.append({ id, kind: 'question', body: { reason } });
  const issue = deps.requirementIssue;
  if (issue == null) return;
  const notify = deps.enqueueComment ?? ((n, b) => deps.forge.addComment(n, b));
  await notify(issue, body);
}

export type RedBranchOutcome = 'green' | 'reran' | 'reverting' | 'reverted' | 'question' | 'pending';

async function finishAfterRevertMerge(
  deps: CompletionDeps,
  revId: string,
  required: readonly string[],
  actions: ReturnType<typeof openActions>,
): Promise<RedBranchOutcome> {
  if (actions.state(revId) !== 'settled') actions.setState(revId, 'settled');
  const phase = intakeDefaultBranchPhase(await deps.forge.listDefaultBranchCheckRuns(), required);
  if (phase === 'green') {
    settleOpenRedIncidents(actions);
    releaseRevertClaims(deps.workspace);
    return 'green';
  }
  if (phase === 'red') {
    await postQuestionOnce(
      deps,
      'question:red-default-after-revert',
      'revert_did_not_heal',
      QUESTION_REVERT_UNHEALED,
    );
    return 'question';
  }
  return 'pending';
}

export async function runRedDefaultBranchRevert(deps: CompletionDeps): Promise<RedBranchOutcome> {
  const required = mergeRequiredCheckNames(deps.settings);
  const defaultChecks = await deps.forge.listDefaultBranchCheckRuns();
  const phase = intakeDefaultBranchPhase(defaultChecks, required);
  const actions = openActions(deps.workspace);

  if (phase === 'green') {
    settleOpenRedIncidents(actions);
    releaseRevertClaims(deps.workspace);
    return 'green';
  }

  const unhealed = await unhealedIncidentQuestion(deps, actions, phase);
  if (unhealed) return unhealed;

  if (phase === 'pending') {
    if (isCancelledOnlyRed(defaultChecks, required)) {
      for (const run of defaultChecks) {
        if (!run.runId || !required.includes(run.name)) continue;
        const id = rerunJournalId(run.runId);
        if (actions.row(id)) continue;
        actions.append({ id, kind: 'rerun', body: { runId: run.runId, check: run.name } });
        await deps.forge.rerunWorkflowRun(run.runId);
        return 'reran';
      }
    }
    return 'pending';
  }

  const attributed = await findLatestAttributedMerge(actions, deps.forge);
  if (!attributed) {
    await postQuestionOnce(deps, 'question:red-default', 'unattributed_red_default', QUESTION_RED_DEFAULT);
    return 'question';
  }

  const { mergeSha } = attributed;
  openRedIncident(actions, mergeSha);
  const revId = revertJournalId(mergeSha);
  const inbox = openInbox(deps.workspace);
  const revertClaim = `claim:revert:${mergeSha}`;
  if (!inbox.row(revertClaim)) {
    inbox.append({ id: revertClaim, kind: 'claim', body: { revert: mergeSha } });
  }

  const expectedBranch = `rt/revert-${mergeSha.slice(0, 7)}`;
  let revertPr = await deps.forge.findPullRequestForBranch(expectedBranch);
  const journalBeforeOpen = actions.row(revId);

  if (!revertPr) {
    if (!journalBeforeOpen) {
      actions.append({
        id: revId,
        kind: 'revert',
        body: { mergeSha, mergeHead: attributed.head, issue: attributed.issue },
      });
    }
    const prepared = await deps.forge.prepareRevertBranch(mergeSha);
    if (prepared.branch !== expectedBranch) {
      throw new Error('prepareRevertBranch returned unexpected branch name');
    }
    await deps.forge.createPullRequest({
      branch: prepared.branch,
      title: `Revert ${mergeSha.slice(0, 7)} after red default branch`,
      body: `Reverts recorded merge commit ${mergeSha}.`,
    });
    revertPr = await deps.forge.findPullRequestForBranch(expectedBranch);
  } else if (!journalBeforeOpen) {
    actions.append({
      id: revId,
      kind: 'revert',
      body: { mergeSha, mergeHead: attributed.head, issue: attributed.issue, pull: revertPr.number },
    });
  }

  if (!revertPr) return 'pending';

  const live = await deps.forge.getPullRequest(revertPr.number);
  if (!live || live.merged) {
    return finishAfterRevertMerge(deps, revId, required, actions);
  }

  const headChecks = await deps.forge.listCheckRuns(live.headSha);
  if (!requiredChecksPass(headChecks, required)) return 'pending';

  if (!(await deps.forge.isPullRequestMerged(live.number))) {
    const ok = await squashIfHeadMatches(deps.forge, live.number, live.headSha);
    if (!ok) return 'pending';
  }

  return finishAfterRevertMerge(deps, revId, required, actions);
}