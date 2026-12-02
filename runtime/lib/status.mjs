import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { openActionJournal } from './action-journal.mjs';
import { daemonStatePaths, fileLedgerStore, loopWorkspace } from './daemon-loop.mjs';
import { legacyStateDir } from './state-dir.mjs';
import { loadGoals } from './goals.mjs';
import { computeMetrics, loadMetricSources } from './metrics.mjs';
import { openInterventions } from './interventions.mjs';
import { selfMetrics } from './self-metrics.mjs';
import { dependencies, selectIssues } from './intake.mjs';
import { normalizeState } from './state.mjs';
import { IN_REPO_DIR } from './project-paths.mjs';
import { homedir, hostname, userInfo } from 'node:os';
import { RULES } from '../../scripts/validate-site.mjs';

export const RUNTIME_DEFAULTS = Object.freeze({ maxWakesPerIssue: 5, maxDeveloperAttempts: 3, maxReviewerUnavailable: 5, heartbeatTimeoutMs: 120000 });

const cleanError = () => 'snapshot source could not be read';
const validTime = (value) => typeof value === 'number' && Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
const isoTime = (value) => validTime(value) ? new Date(value).toISOString() : null;

async function readLocalSnapshot(workRoot) {
  const stateRoot = join(workRoot, 'state');
  const names = await readdir(stateRoot);
  const files = new Map();
  for (const name of names) {
    const epochMatch = /^~([0-9a-f]+)\.epoch-(\d+)\.json$/.exec(name);
    let id, epoch;
    if (epochMatch) {
      id = Buffer.from(epochMatch[1], 'hex').toString('utf8');
      epoch = Number(epochMatch[2]);
      if (Buffer.from(id).toString('hex') !== epochMatch[1] || !Number.isSafeInteger(epoch)) continue;
    } else if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.json$/.test(name)) {
      id = name.slice(0, -5);
      epoch = -1;
    } else continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) continue;
    if (!files.has(id) || epoch > files.get(id).epoch) files.set(id, { name, epoch });
  }
  const issues = [];
  let complete = true;
  for (const [id, { name }] of files) {
    try {
      const raw = JSON.parse(await readFile(join(stateRoot, name), 'utf8'));
      const state = normalizeState(id, raw);
      if (state.lastEvent != null && (typeof state.lastEvent !== 'object' || Array.isArray(state.lastEvent))) { state.lastEvent = null; complete = false; }
      if (state.lastEvent?.type != null && typeof state.lastEvent.type !== 'string') { state.lastEvent.type = null; complete = false; }
      for (const [object, key] of [[state, 'heartbeatAt'], [state.lastEvent, 'at']]) {
        if (object?.[key] != null && !validTime(object[key])) { object[key] = null; complete = false; }
      }
      issues.push(state);
    } catch { complete = false; }
  }
  return { issues, complete };
}

const shortText = (value) => typeof value === 'string' && !/[\r\n]/.test(value) && value.length <= 160 ? value : null;
const verdict = (state, gate) => {
  const passed = Array.isArray(state?.gateRecord?.passed) && state.gateRecord.passed.includes(gate);
  if (passed) return { result: 'passed', scope: null, blockReason: null };
  const heldGate = state?.status === 'waiting_external' && state?.lastEvent?.type === 'finalize_hold'
    && typeof state.lastEvent.detail === 'string' ? /^(gate[012]): /.exec(state.lastEvent.detail)?.[1] : null;
  return heldGate === gate ? { result: 'waiting', scope: null, blockReason: null } : null;
};
const budget = (used, limit) => ({
  used: Number.isSafeInteger(used) && used >= 0 ? used : null,
  remaining: Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(limit) && limit >= 0 ? Math.max(0, limit - used) : null,
});

// Actions the owner still has to act on: confirm or amend, approve, or retry a failed rollback.
const OPEN_ACTION_STATES = ['executed_pending_confirmation', 'awaiting_approval', 'revert_failed'];
// Read-only: opening the journal performs no side effect. The journal root is the workspace above `<IN_REPO_DIR>`.
const openActions = (workRoot) => {
  const abs = resolve(workRoot);
  const root = basename(abs) === IN_REPO_DIR ? dirname(abs) : abs;
  return openActionJournal(root).list().filter((a) => OPEN_ACTION_STATES.includes(a.state)).map(({ id, kind, issue, state }) => ({ id, kind, issue, state }));
};

// The daemon state dir: `<anchor>/state` for an external anchor (no `<IN_REPO_DIR>` inside, as the daemon takes it); `<workspace>/<IN_REPO_DIR>/state` for a legacy root.
const stateDirOf = (workRoot) => (basename(resolve(workRoot)) !== IN_REPO_DIR && !existsSync(join(workRoot, IN_REPO_DIR))
  ? daemonStatePaths(workRoot).stateDir : legacyStateDir(loopWorkspace(workRoot) ?? resolve(workRoot)));

const DAY = 86_400_000;
// Self-supervision block (#419): ledger metrics plus #337's tokens per merged PR and first-pass rate over the same window.
async function selfSupervision(workRoot, now) {
  const stateDir = stateDirOf(workRoot);
  const windowDays = await loadGoals().then((goals) => goals.metrics.windowDays, () => 7);
  const ledgerFile = join(stateDir, 'interventions.jsonl');
  const freezeFile = join(stateDir, 'freeze-ledger.jsonl');
  const metrics = !existsSync(ledgerFile) ? { na: 'intervention ledger absent' }
    : !existsSync(freezeFile) ? { na: 'freeze ledger absent' }
      : selfMetrics({ entries: openInterventions(resolve(workRoot), { stateDir }).entries().entries, freezes: fileLedgerStore(freezeFile).load(), now, windowDays });
  const total = await loadMetricSources(workRoot).then(
    (sources) => computeMetrics({ since: now - windowDays * DAY, until: now, owner: null, ...sources }).total,
    () => null,
  );
  const unreadable = { na: 'metric sources could not be read' };
  return {
    ...metrics,
    tokensPerMergedPr: total ? (total.tokensPerMergedPr.na ? total.tokensPerMergedPr : total.tokensPerMergedPr.perPr) : unreadable,
    firstPassRate: total ? (total.firstDispatchSuccess.na ? total.firstDispatchSuccess : total.firstDispatchSuccess.rate) : unreadable,
  };
}

/** Collect a best-effort, read-only status snapshot. Sources may be injected for synthetic tests. */
export async function collectStatus({ workRoot = '.', sources = {}, now = Date.now, budgets = {}, heartbeatTimeoutMs = RUNTIME_DEFAULTS.heartbeatTimeoutMs } = {}) {
  const generatedAt = new Date(now()).toISOString();
  let remote = { refreshed: false, status: 'not refreshed', error: null };
  let remoteData = null;
  try {
    remoteData = await (sources.github?.() ?? Promise.resolve({ issues: [], queue: [] }));
    remote = { refreshed: true, status: 'refreshed', error: null };
  } catch {
    remote = { refreshed: false, status: 'not refreshed', error: cleanError() };
  }
  let localData = null;
  let local = { available: false, status: 'no local snapshot', error: null };
  try {
    localData = await (sources.local?.() ?? readLocalSnapshot(workRoot));
    local = { available: true, complete: localData.complete !== false, status: localData.complete === false ? 'incomplete' : 'available', error: localData.complete === false ? cleanError() : null };
  } catch {
    local = { available: false, status: 'no local snapshot', error: cleanError() };
  }
  const localIssues = new Map((localData?.issues ?? []).map((state) => [String(state.id), state]));
  const remoteIssues = remoteData?.issues ?? [];
  const ids = new Set([...remoteIssues.map((issue) => String(issue.number ?? issue.id)), ...localIssues.keys()]);
  const issues = [...ids].filter((id) => id !== 'undefined').map((id) => {
    const remoteIssue = remoteIssues.find((issue) => String(issue.number ?? issue.id) === id);
    const state = localIssues.get(id);
    const labels = (remoteIssue?.labels ?? []).map((label) => typeof label === 'string' ? label : label.name).filter(Boolean);
    const event = state?.lastEvent;
    return {
      id,
      title: remoteIssue?.title ?? null,
      metadata: { labels, state: remoteIssue?.state ?? null, updatedAt: remoteIssue?.updatedAt ?? null },
      stage: state?.phase ?? state?.checkpoint?.phase ?? null,
      pr: remoteData?.linkedPRs == null ? null : (remoteData.linkedPRs[id] ?? []),
      updatedAt: isoTime(event?.at) ?? (remoteIssue?.updatedAt ?? null),
      status: state?.status ?? null,
      heartbeat: isoTime(state?.heartbeatAt),
      heartbeatLive: validTime(state?.heartbeatAt) && Number.isFinite(heartbeatTimeoutMs) ? now() - state.heartbeatAt <= heartbeatTimeoutMs : null,
      gates: {
        gate: verdict(state, 'gate0'),
        review: verdict(state, 'gate1'),
        xCheck: verdict(state, 'gate2'),
      },
      waiting: event?.type?.startsWith('waiting') || state?.status?.startsWith('waiting')
        ? { type: shortText(event?.type) ?? state.status, conclusion: shortText(state?.pause?.category), waitingOn: state?.pause?.kind === 'ask' ? 'owner' : null, since: isoTime(event?.at) }
        : null,
      attempts: state?.attempts ?? null,
      budgets: {
        wakes: budget(state?.attempts?.wakes, budgets.maxWakesPerIssue),
        developerRetries: budget(state?.attempts?.developer, budgets.maxDeveloperAttempts),
        reviewerUnavailable: budget(state?.attempts?.reviewerUnavailable, budgets.maxReviewerUnavailable),
      },
    };
  });
  const activeIssues = issues.filter((issue) => issue.status === 'working' || (issue.metadata.labels.includes('rt:running') && !['waiting_person', 'waiting_external', 'blocked', 'out-of-scope'].includes(issue.status) && !issue.metadata.labels.some(label => ['rt:ask', 'rt:blocked'].includes(label))));
  const activeIssue = activeIssues[0] ?? null;
  const blockers = issues.filter((issue) => ['blocked', 'waiting_person', 'interrupted', 'out-of-scope'].includes(issue.status) || issue.metadata.labels.some((label) => ['rt:blocked', 'rt:ask'].includes(label))).map(({ id, status, waiting, metadata }) => ({ id, status: status ?? (metadata.labels.includes('rt:blocked') ? 'blocked' : 'waiting_person'), waiting }));
  let actions = null;
  try { actions = openActions(workRoot); } catch { actions = null; }
  const quotaWait = remoteData?.quotaWait ?? null;
  const queue = Array.isArray(remoteData?.queue) ? remoteData.queue.map(String) : null;
  const heartbeatTimes = issues.map((issue) => issue.heartbeat).filter(Boolean);
  return {
    generatedAt,
    remote,
    local,
    queue: { count: queue?.length ?? null, issueIds: queue },
    active: { issue: activeIssue?.id ?? null, issueIds: activeIssues.map(issue => issue.id), idle: activeIssue ? false : (remote.refreshed && local.available && local.complete ? true : null) },
    blockers,
    actions,
    blockerCount: remote.refreshed && local.available && local.complete ? blockers.length : null,
    quotaWait,
    issues,
    heartbeat: { latest: heartbeatTimes.sort().at(-1) ?? null },
    waiting: issues.filter((issue) => issue.waiting).map(({ id, waiting }) => ({ id, ...waiting })),
    recentMerges: remoteData?.recentMerges ?? localData?.recentMerges ?? null,
    budgets: {
      wakes: budgets.maxWakesPerIssue ?? null,
      developerRetries: budgets.maxDeveloperAttempts ?? null,
      reviewerUnavailable: budgets.maxReviewerUnavailable ?? null,
    },
    selfSupervision: await selfSupervision(workRoot, now()),
  };
}

/** Render every top-level snapshot field in a stable, English-only text view. */
export function formatStatus(snapshot) {
  return Object.entries(snapshot).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const display = (value) => value == null ? 'Unknown' : typeof value === 'object' ? JSON.stringify(value) : String(value);
const list = (values, render) => Array.isArray(values) && values.length ? `<ul>${values.map((value) => `<li>${render(value)}</li>`).join('')}</ul>` : '<p>None</p>';

/** Render a snapshot as a self-contained, read-only HTML document. */
export function renderStatusHtml(snapshot) {
  const field = (name, value) => `<dt>${escapeHtml(name)}</dt><dd>${escapeHtml(display(value))}</dd>`;
  const issues = list(snapshot.issues, (issue) => `<strong>#${escapeHtml(issue.id)} ${escapeHtml(issue.title ?? '')}</strong><dl>${[
    field('Labels', issue.metadata?.labels?.join(', ')), field('Status', issue.status), field('Stage', issue.stage),
    field('Updated', issue.updatedAt), field('Heartbeat live', issue.heartbeatLive), field('Linked pull requests', issue.pr),
    field('Gate', issue.gates?.gate), field('Review', issue.gates?.review), field('Cross-check', issue.gates?.xCheck),
    field('Waiting', issue.waiting), field('Budget', issue.budgets),
  ].join('')}</dl>`);
  const active = snapshot.active?.issue
    ? `Issue #${escapeHtml(snapshot.active.issue)}`
    : snapshot.active?.idle === true ? 'Idle' : 'Unknown';
  const quota = snapshot.quotaWait == null ? '' : `<section><h2>Quota wait</h2><p>${escapeHtml(display(snapshot.quotaWait))}</p></section>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Read-only status snapshot</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:auto;padding:1rem;color:#17212b}header,section{border-bottom:1px solid #ccd3da;padding:.75rem 0}header{font-weight:700}h1{font-size:1.6rem}h2{font-size:1.2rem}dl{display:grid;grid-template-columns:minmax(8rem,1fr) 2fr;gap:.25rem .75rem}dd{margin:0;overflow-wrap:anywhere}ul{padding-left:1.25rem}li{margin:.6rem 0}section.overview{order:-1}@media(max-width:35rem){body{padding:.75rem}dl{grid-template-columns:1fr}dd{margin-bottom:.4rem}}</style></head><body>
<header>This is a read-only snapshot, not a live console.</header><main><h1>Status snapshot</h1>
<section class="overview"><h2>Overview</h2><dl>${field('Snapshot time (UTC)', snapshot.generatedAt)}${field('Queue length', snapshot.queue?.count)}${field('In flight', active)}${field('Blockers', snapshot.blockerCount)}${field('Quota wait active', snapshot.quotaWait == null ? 'Inactive' : 'Active')}${field('Remote', snapshot.remote?.status)}${field('Local snapshot', snapshot.local?.status)}</dl></section>
<section><h2>Blockers and waiting</h2>${list(snapshot.blockers, (item) => `Issue #${escapeHtml(item.id)} · ${escapeHtml(item.status)} · ${escapeHtml(display(item.waiting))}`)}</section>
<section><h2>Queue</h2>${list(snapshot.queue?.issueIds, (id) => `Issue #${escapeHtml(id)}`)}</section>
<section><h2>In-flight details</h2><p>${escapeHtml(active)}</p>${list(snapshot.active?.issueIds, (id) => `Issue #${escapeHtml(id)}`)}</section>
<section><h2>Gate conclusions</h2>${list(snapshot.issues, (issue) => `Issue #${escapeHtml(issue.id)}: ${escapeHtml(display(issue.gates))}`)}</section>
${quota}<section><h2>Recent merges</h2>${list(snapshot.recentMerges, (merge) => `PR #${escapeHtml(merge.number)} · ${escapeHtml(merge.title)} · ${escapeHtml(merge.mergedAt)}`)}</section>
<section><h2>Per-issue details and budget</h2>${issues}</section></main></body></html>`;
}

export async function runStatus({ argv = [], cwd = process.cwd(), sources, now } = {}) {
  const { parseArgs } = await import('node:util');
  const { values } = parseArgs({ args: argv, options: {
    json: { type: 'boolean' }, html: { type: 'boolean' }, output: { type: 'string', short: 'o' }, publish: { type: 'string' }, 'work-root': { type: 'string' }, queue: { type: 'string' }, repo: { type: 'string' }, providers: { type: 'string' },
  } });
  if (values.html && !values.output && !values.publish) throw new Error('status --html requires -o FILE or --publish FILE');
  if (values.publish && values.output) throw new Error('status --publish cannot be combined with -o');
  let selectedSources = sources;
  if (!selectedSources && values.providers) {
    const { pathToFileURL } = await import('node:url');
    const { resolve } = await import('node:path');
    selectedSources = (await import(pathToFileURL(resolve(values.providers)).href)).default;
  }
  if (!selectedSources) {
    const { createGitHubReader } = await import('../../scripts/github-read.mjs');
    const reader = createGitHubReader({ repo: values.repo });
    selectedSources = {
      async github() {
        const [repository, issues] = await Promise.all([reader.getRepository(), reader.listIssues()]);
        const owner = repository.owner;
        const [recentMerges, linkedPRs] = await Promise.all([
          reader.listRecentMerges().catch(() => null),
          reader.listLinkedPullRequests(repository).catch(() => null),
        ]);
        const dependencyIds = new Set(issues.flatMap((issue) => dependencies(issue.body)));
        const dependencyStates = {};
        let complete = true;
        await Promise.all([...dependencyIds].map(async (number) => {
          try { dependencyStates[number] = (await reader.getIssue(number))?.state; if (!['OPEN', 'CLOSED'].includes(String(dependencyStates[number]).toUpperCase())) complete = false; } catch { complete = false; }
        }));
        const queue = selectIssues({ issues, owner, dependencyStates }).issues;
        return { issues, recentMerges, linkedPRs, queue: complete ? queue.map((issue) => issue.id) : null };
      },
    };
  }
  const snapshot = await collectStatus({ workRoot: values['work-root'] ?? cwd, sources: selectedSources, now, budgets: RUNTIME_DEFAULTS, heartbeatTimeoutMs: RUNTIME_DEFAULTS.heartbeatTimeoutMs });
  const output = values.html ? renderStatusHtml(snapshot) : values.json ? JSON.stringify(snapshot, null, 2) : formatStatus(snapshot);
  const outputPath = values.publish ?? (values.html ? values.output : null);
  if (outputPath) {
    const privateValues = [homedir(), hostname(), userInfo().username].filter((value) => value && value.length >= 3);
    const problems = [];
    for (const [label, rule] of RULES) if (rule.test(output)) problems.push(label);
    if (/(?:\b[A-Za-z0-9-]+\.)+(?:example|test|invalid|localhost|local|internal)\b/i.test(output)) problems.push('hostname');
    if (/\b[A-Za-z0-9-]+\.[A-Za-z0-9-]+\.[A-Za-z]{2,}\b/i.test(output)) problems.push('hostname');
    if (privateValues.some((value) => output.includes(value))) problems.push('local host identifier');
    if (problems.length) throw new Error(`status publication failed privacy scan: ${[...new Set(problems)].join(', ')}`);
  }
  return { snapshot, output, outputPath };
}
