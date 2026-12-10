#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PathEscapeError, assertSafeId } from './lib/paths.mjs';
import { acquireLock } from './lib/lock.mjs';
import { IN_REPO_DIR } from './lib/project-paths.mjs';
import { readQueue, isTerminal } from './lib/queue.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createStateStore, ledgerEntry, PHASES, CorruptStateError, StaleEpochError } from './lib/state.mjs';
import { classify } from './lib/classify.mjs';
import { createIntakeProvider, linkedPullRequests } from './lib/intake.mjs';
import { intakeCycle } from './lib/intake-cycle.mjs';
import { createGitHubReader, createGitHubWriter } from '../scripts/github-read.mjs';
import { CLAIM_MARKER, createClaimCoordinator } from './lib/claim.mjs';
import { runWorkers } from './lib/workers.mjs';
import { createWorktreeManager, syncWithBase, runShell, headCommitAt } from './lib/worktree.mjs';
import { stackStatus } from './lib/merge-order.mjs';
import { applyDecision, parseDecisionFile, resumeAfterOwnerReply, validateDecision } from './lib/decisions.mjs';
import { createModelRouter, escalationAttemptBudget } from './lib/routing.mjs';
import { runGates, recoverRedMain } from './lib/gates.mjs';
import { hasOwnerRun } from './lib/owner-run.mjs';
import { createTriageGate } from './lib/triage-rows.mjs';
import { loadUsageLedger, recordUsageRow } from './lib/usage-ledger.mjs';
import { createReviewPrecondition } from './lib/review-precondition.mjs';
import { createProductionAdapter } from './lib/production.mjs';
import { createTieredMerge } from './lib/merge-tier.mjs';
import { readMergeConfig, readMergeTiers } from './lib/merge-mode.mjs';
import { loadLocalChecksConfig } from './lib/local-checks.mjs';
import { projectLabels } from './lib/label-projection.mjs';
import { observeAndCheckTransition } from './lib/observe.mjs';
import { runStatus, RUNTIME_DEFAULTS } from './lib/status.mjs';
import { runMetrics } from './lib/metrics.mjs';
import { loadRouting, routingFacts, renderRolePrompt, RoutingError } from './lib/routing.mjs';
import { preload } from './lib/role-memory.mjs';
import { reflect } from './lib/reflect.mjs';
import { openMemoryStore } from './lib/memory-store.mjs';
import { createShadowGitHub, createShadowProvider, writeShadowCycle } from './lib/shadow.mjs';
import { implementerRole, chiefAuthored } from './lib/rework.mjs';
import { CANDIDATES_FILE } from './lib/harness.mjs';
import { createCandidateRouter, nextChainIndex } from './lib/fallback.mjs';
import { openTimers } from './lib/event-timers.mjs';
import { loadCandidateRecords, openContinuation, runRound, saveCandidateRecords } from './lib/executor-record.mjs';
import { runLoop, loopWorkspace, daemonStatePaths, cycleSteps, fileLedgerStore, EXIT_CYCLE_DEADLINE, DEFAULT_POLL_MS } from './lib/daemon-loop.mjs';
import { createResourceGovernor } from './lib/prune.mjs';
import { makeDispatchLine, ownerOf } from './lib/daemon-cards.mjs';
import { sweepAskTimeouts } from './lib/ask-timeout.mjs';
import { openInbox } from './lib/event-inbox.mjs';
import { openActionJournal } from './lib/action-journal.mjs';
import { loadAutonomy } from './lib/autonomy.mjs';
import { applyActionReply } from './lib/action-replies.mjs';
import { recordOwnerEvent } from './lib/intervention-producers.mjs';
import { openInterventions } from './lib/interventions.mjs';
import { ensureSelfReviewTimer, gatherInputs, runSelfJob } from './lib/self-review-filer.mjs';
import { loadGoals } from './lib/goals.mjs';
import { createWakeSignal } from './lib/event-wake.mjs';
import { openOutbox, dispatch } from './lib/outbox.mjs';
import { ensurePatrolTimer, patrolCadenceMs, runPatrol } from './lib/patrol-timer.mjs';
import { createGitHubOutboxProvider } from './lib/outbox-github.mjs';
import { loadImRouter, withIm } from './lib/outbox-im.mjs';
import { createWebhookSink, withWebhook } from './lib/outbox-webhook.mjs';
import { startConfiguredListener } from './lib/webhook-listener.mjs';
import { selfMetrics } from './lib/self-metrics.mjs';
import { anomalies, buildDigest, deadLetterCount, enqueueAnomalies, enqueueDigest, ensureDigestTimer } from './lib/digest.mjs';
import { notifyEvent } from './lib/watch-rules.mjs';
import { runChiefCli } from './lib/chief-session.mjs';
import { executeGate, planGateEnabled, runE2e, loadE2eConfig } from './lib/pipeline.mjs';
import { checkWorkspacePin } from './lib/version-pin.mjs';
import { loadConfigLayers } from './lib/config-layers.mjs';

const STAGE = { developing: 'developer', testing: 'test', reviewing: 'reviewer', finalizing: 'finalize' };
/**
 * PR body client for the merge entry point. Live: the write goes to the provider and the re-read is a provider read.
 * Shadow (the wrapper is marked `shadow`): the write stays a recorded no-op, and the re-read sees the body the merge
 * wrote, so shadow decides on what live would have persisted. Every read is still a real read, as in live.
 */
function pullRequestBodyClient(client) {
  if (!client?.updatePullRequestBody) return undefined;
  if (!client.shadow) return { read: (pr) => client.getPullRequestBody(pr), write: (pr, body) => client.updatePullRequestBody(pr, body) };
  const written = new Map();
  return {
    read: async (pr) => { const body = await client.getPullRequestBody(pr); return written.get(pr) ?? body; },
    write: async (pr, body) => { written.set(pr, body); await client.updatePullRequestBody(pr, body); },
  };
}
/** Outcomes after which an issue is abandoned for good, so its worktree is removed (see `removeWorktree`). */
const ABANDONED = new Set(['stop', 'out-of-scope', 'cancelled']);
/** Passes after which an unresolved pre-merge marker is reported even when it is younger than `mergeUnknownTimeoutMs`. */
const MERGE_UNKNOWN_MAX_ATTEMPTS = 3;
/** Outbox retry policy: a failed item waits backoff * 2^(failures-1) ms, and is dead-lettered after this many failures. */
const OUTBOX_BACKOFF_MS = 60_000;
const OUTBOX_DEAD_AFTER = 5;

// Triage rows of one issue's reviewer rounds: the gate persists this round's rows and reads the earlier ones.
// The reviewed head's commit time (`commitTime`, default `headCommitAt`); a missing commit rejects, so the triage step fails closed.
export async function triageGate(workRoot, repoRoot, issue, head, commitTime) {
  return createTriageGate({ file: join(daemonStatePaths(workRoot).stateDir, 'triage', `${assertSafeId(issue)}.json`), issue, latestCommitAt: await commitTime(repoRoot, head) });
}

// Self-supervision signals for the digest and the anomaly rules, read from the intervention ledger and the freeze ledger.
function supervisionSignals({ workspace, stateDir, goals, outbox, now }) {
  const entries = openInterventions(workspace, { stateDir }).entries().entries;
  const freezes = fileLedgerStore(join(stateDir, 'freeze-ledger.jsonl')).load();
  return { entries, metrics: selfMetrics({ entries, freezes, now, windowDays: goals.metrics.windowDays }), thresholds: goals.metrics, deadLetters: deadLetterCount(outbox) };
}
/** Sent in the same session when a finalizing wake ends without a usable DECISION; the wake budget is not spent. */
const DECISION_REASK = 'Your DECISION was missing or invalid. Reply with only the decision file for this turn, starting with the DECISION=<do|continue|ask|out-of-scope|decompose|done> line, then its required lines. Do no other work.';
const PLAN_PROMPT = 'Before any edit, write the technical plan for this issue as one fenced block opening with ```rt-plan: a JSON object with a non-empty "approach" string and array fields "files", "risks" and "tests". Do no other work.';
const PLAN_REASK = 'Your rt-plan was missing or invalid. Reply with only the fenced ```rt-plan JSON block described above. Do no other work.';
/** Technical-plan gate before execute: one re-ask for a missing or invalid plan, then degraded. Records the plan or the degraded flag on the line; never stops the issue. */
async function runPlanGate(call, store, id) {
  const turn = async (prompt) => (await call({ plan: { prompt } }))?.output ?? '';
  let gate = executeGate(await turn(PLAN_PROMPT), { reasked: false });
  if (gate.action === 're-ask') gate = executeGate(await turn(PLAN_REASK), { reasked: true });
  await store.update(id, (s) => { s.plan = gate.plan ?? { degraded: true }; });
}
const parsesAsDecision = (raw) => { try { typeof raw === 'string' ? parseDecisionFile(raw) : validateDecision(raw); return true; } catch { return false; } };
export const EXIT_LOCKED = 75;
export const EXIT_LOCK_LOST = 76;

/**
 * Process exit code for a `runQueue` result: 0 ok, 75 locked (another pass is running), 76 lock lost (pass aborted).
 * `abandonedHandler` does not change the code; the CLI additionally ends the process (see `runQueue`).
 */
export function exitCodeFor(result) {
  if (result?.status === 'locked') return EXIT_LOCKED;
  if (result?.status === 'lock_lost') return EXIT_LOCK_LOST;
  return 0;
}

/** The self-review tracker client: reads from `reader`; `search` and the writes go through the shadow fence when `shadow`. */
export function createSelfReviewClient({ reader, writer, shadow, attempted }) {
  const out = shadow ? createShadowGitHub(writer, attempted) : writer;
  return { listOpen: () => reader.listIssues(), listClosed: () => reader.listClosedIssues(), listLinked: async () => typeof reader.listLinkedPullRequests === 'function' ? { ...await linkedPullRequests(reader), open: await reader.listOpenPullRequestTitles(await reader.getRepository()) } : {}, getIssue: (n) => reader.getIssue(n), search: writer.searchIssues, createIssue: out.createIssue, createComment: out.createComment, createLabel: out.createLabel, addLabel: out.addLabel, removeLabel: out.removeLabel };
}

/** Appends the role's preloaded memory (capped by preload) under `## Memory`; the prompt is unchanged when there is none. */
export function appendMemory(promptText, { store, role }) {
  const memory = preload({ store, role });
  return memory ? `${promptText}\n\n## Memory\n${memory}` : promptText;
}

/**
 * One reflection per event id: a marker row `event:<id>` (layer 0, which preload, promote and prune ignore) is written after
 * `reflect` and makes a replayed event a no-op, so the provider is called once and at most one layer-2 row exists.
 * A provider error leaves no marker, so the event may be retried later.
 */
export async function reflectOnce({ store, provider, event, role }) {
  const marker = `event:${event.id}`;
  if (store.get(marker)) return { status: 'replayed' };
  const result = await reflect({ event, provider, store, role });
  store.save({ layer: 0, role, id: marker });
  return result;
}

/**
 * One pass over the queue: each runnable issue gets at most one wake.
 *
 * `handler({ item, phase, stage, role, state, heartbeat, recordArtifacts, signal, routing })` performs one phase and returns
 * `{ exitCode, timedOut, output, scopeMismatch, humanBlock, artifacts, changedFiles, ruleRelated }`.
 * CLI routing supplies `facts.roles` (harness, model, tier) and rendered `prompts` to the trusted handler.
 * On a `reviewing` result, the injected handler may set `ruleRelated: true` only when its structured
 * review metadata identifies the rejection as caused by a rule/policy issue; this explicit signal is
 * persisted with a terminal review rejection so a later rules fingerprint change can re-evaluate it.
 * It is optional, and generic rejected verdicts do not imply it.
 * It must not delete worktree / diff / output artifacts; it reports their paths (returned or via
 * `recordArtifacts`, which persists them immediately so a crash cannot lose the record).
 * For auto-merge, `autoMerge.context({ item, state, result, signal })` supplies the PR number, head, tree,
 * boolean highRisk and changedFiles. `autoMerge.gates` and `autoMerge.github` provide injected gate and
 * GitHub operations; `autoMerge.github.getPullRequest` must return { state, draft, head, mergeable, files, body },
 * where files is the pull request's changed paths (the merge entry point re-derives the safety-file set
 * from it and fails closed when it is missing), and `state: 'merged'`/`merged: true` plus an optional
 * `mergeCommit` SHA lets the monitor resolve a merge whose outcome was unknown. Gate records are persisted in the issue state; the merge
 * entry point rechecks the PR and CI. GitHub intake requires `--providers MODULE`, a trusted module exporting the production providers.
 * For a file queue, the trusted handler module may export `observationClients`; missing clients fail closed.
 *
 * A `stage:'merging'` record is written immediately before the squash (`pr`, `head`, `tree`, `since`) and replaced
 * by `{ stage:'monitoring', mergeCommit }` after success. A later pass resolves a leftover marker from the live
 * pull request instead of pausing forever: open or closed-unmerged clears the hold, merged continues into
 * monitoring, and an outcome that stays unknown past `mergeUnknownTimeoutMs` (default 15 min) or
 * `MERGE_UNKNOWN_MAX_ATTEMPTS` passes is reported once through `github.createIssue` while the hold stays. An
 * operator clears a hold with `rtd.mjs --work-root DIR --providers MODULE --clear-main-pause` (`clearMainPause`).
 *
 * A failed or timed-out `finalizing` step ends the wake as `interrupted` (decision `ask`, class
 * `finalize_failure`, `recovery.resumePhase = 'finalizing'`): it is not retried from development and
 * spends no developer retry. A `PathEscapeError` thrown by the handler's own `recordArtifacts()` is a
 * scope mismatch (`out-of-scope`), not a developer failure. A gate *hold* in the finalizing auto-merge
 * step (nothing merged: pending CI, missing recorded safety approval, reviewer unavailable, or a
 * transient gate/CI error) is not terminal: the wake ends as `waiting_external` (decision `wait`, class
 * `finalize_hold`) with `recovery` untouched and the persisted gate record kept, so a later wake resumes
 * at `finalizing` and reuses the gates that already passed.
 *
 * Liveness contract: the single-flight lock has a lease of `lockTtlMs`. It is renewed at the start of
 * every wake and phase, by every `heartbeat()` call, and automatically on an unref'd timer while the
 * queue is being read (an injected queue provider may run for any length of time) and while a handler runs
 * (every `max(lockRenewMinMs, floor(lockTtlMs / 3))` ms, `lockRenewMinMs` defaults to 1000; a `TypeError` is
 * thrown up front unless both are positive and `lockRenewMinMs <= lockTtlMs / 2`), so a quiet
 * provider or handler keeps the lock and no other process can run the same queue meanwhile. `heartbeat()` stays
 * available as an extra liveness signal for the per-issue lease. When the lock is lost (a refresh fails
 * or throws) the `signal` passed to the handler is aborted and the wake is aborted once the handler
 * settles. The lock is also checked once after the queue was read and again as the very first step of every
 * wake, before any per-issue state is read or written: a pass that lost the lock while the queue was being
 * read returns `lock_lost` with no outcomes and never starts a wake. No further handler runs, nothing more is recorded for the interrupted phase (the handler's
 * own `recordArtifacts()` / `heartbeat()` calls reject), the other process's lock is left alone,
 * per-issue state and artifacts are kept, and nothing at all is written for the issue afterwards (the
 * issue lease is not released; it expires on its own and the successor owns the state).
 * The pass then returns `{ status:'lock_lost', outcomes, skipped }` (outcomes holds finished issues
 * and the interrupted one with `status:'lock_lost'`; it is empty when the lock was lost while the queue was read). The CLI exits 0 for `ok`, 75 (`EXIT_LOCKED`) for
 * `locked` and 76 (`EXIT_LOCK_LOST`) for `lock_lost`, see `exitCodeFor()`.
 *
 * Hardening: a handler result that is not a plain object (undefined, null, ...) is a failure; success is a numeric
 * `exitCode === 0` with no `signal` (see classify). `phaseTimeoutMs` (default 1 h) aborts a handler that does not settle
 * (its `signal` fires and the step is classified as a timeout for its stage); `queueTimeoutMs` (default 10 min) rejects
 * `runQueue` with `code: 'RT_QUEUE_TIMEOUT'` for a queue provider that does not settle (both release the lock;
 * `Infinity` disables). A phase that times out is closed: the handler may keep running (it is only signalled), but its
 * `heartbeat()` and `recordArtifacts()` throw `phase closed` and write nothing from then on. The wake waits up to
 * `graceMs` (default 5 s) for the abandoned handler to settle, records a recoverable state and ends: a timed-out
 * developer or test phase spends one developer retry and leaves the issue `queued` (resume from developing, outcome
 * status `queued`, decision `wait`; the retry budget still applies), a timed-out reviewer is `waiting_external`, a timed-out
 * finalizing is `interrupted`. No new phase or retry starts in the same wake, so work on one issue never overlaps and
 * the lease is only released after the handler settles; the next wake resumes. The phase
 * and queue timeout timers keep the process alive (not unref'd), so a never-settling handler or queue provider ends
 * with the timeout recorded (or `RT_QUEUE_TIMEOUT` thrown) instead of a silent exit. State writes are fenced by the lock epoch (`StaleEpochError` -> `lock_lost`). A corrupt state
 * file ends that issue as `{status:'failed', reason:'corrupt_state', decision:'ask'}` and the file is left untouched; the pass
 * continues. The default `owner` is unique per call. One work root per queue: the lock is per work root.
 *
 * Abandoned handlers retain the queue lock and issue lease with background renewal until they settle.
 * No further work starts in the pass. The CLI exits after recording the recoverable state.
 *
 * CLI: `rtd.mjs --work-root DIR --queue FILE --handler MODULE --routing FILE [--phase-timeout-ms N] [--queue-timeout-ms N] [--grace-ms N]`. `--handler` is trusted operator code,
 * deliberately outside work-root confinement (only paths under the work root are confined).
 * `rtd.mjs --work-root DIR --providers MODULE --clear-main-pause` clears a stale main hold (see `clearMainPause`).
 *
 * @returns {Promise<{status:'locked', holder:object, reason:string} | {status:'lock_lost', outcomes:object[], skipped:object[], abandonedHandler?:true} | {status:'ok', outcomes:object[], skipped:object[], abandonedHandler?:true}>}
 */
export async function runQueue({
  workRoot, queue, handler, now = Date.now, owner = `rtd-${process.pid}-${randomUUID()}`,
  leaseTtlMs = 60_000, heartbeatTimeoutMs = RUNTIME_DEFAULTS.heartbeatTimeoutMs, lockTtlMs = 5 * 60_000, lockRenewMinMs = 1000,
  maxWakesPerIssue = RUNTIME_DEFAULTS.maxWakesPerIssue, maxDeveloperAttempts = RUNTIME_DEFAULTS.maxDeveloperAttempts, maxReviewerUnavailable = RUNTIME_DEFAULTS.maxReviewerUnavailable,
  phaseTimeoutMs = 60 * 60_000, queueTimeoutMs = 10 * 60_000, graceMs = 5000,
  mergeUnknownTimeoutMs = 15 * 60_000,
  githubClient, outbox, repoRoot, workers = 2, baseBranch = 'main', baseSync = true, autoMerge, observationClients, models = {}, routing,
  escalationAdapter, modelRouter, maxEscalationAttempts = 2, chiefImplements = false, preDispatch, memory,
  candidates, fallbackChain, probe, probeIntervalMs, claimHold = false, planGate = false, e2eConfig = {}, e2eExec = runShell, notify, commitTime = headCommitAt,
}) {
  if (typeof handler !== 'function') throw new TypeError('handler must be a function');
  observationClients ??= autoMerge?.observationClients;
  if ((autoMerge?.production || githubClient) && !observationClients) throw new TypeError('production observation clients are required');
  if (githubClient && !repoRoot) throw new TypeError('repoRoot is required for tracker workers');
  const mergeMode = await readMergeConfig();
  const localChecks = await loadLocalChecksConfig();
  const { values: { holdoutCommand } } = await loadConfigLayers({ name: 'limits', workspace: repoRoot ?? workRoot });
  // Merge tiers (#604) are default-off; when on, both merge call sites share one tier policy and journal root.
  const mergeTiers = await readMergeTiers();
  const tierRoot = loopWorkspace(workRoot);
  if (mergeTiers && !tierRoot) throw new TypeError(`mergeTiers requires a work root named ${IN_REPO_DIR}`);
  const mergeOptions = { enabled: mergeTiers, autonomy: mergeTiers ? (await loadAutonomy()).autonomy : undefined, root: tierRoot, mode: mergeMode, localChecks };
  // The lock must be renewed well before it expires: at least two renewals fit into one lease.
  for (const [name, value] of [['lockTtlMs', lockTtlMs], ['lockRenewMinMs', lockRenewMinMs], ['leaseTtlMs', leaseTtlMs]]) {
    if (!(typeof value === 'number' && Number.isFinite(value) && value > 0)) throw new TypeError(`${name} must be a positive number`);
  }
  for (const [name, value] of [['phaseTimeoutMs', phaseTimeoutMs], ['queueTimeoutMs', queueTimeoutMs]]) {
    if (!(typeof value === 'number' && value > 0)) throw new TypeError(`${name} must be a positive number (Infinity disables it)`);
  }
  if (!(typeof graceMs === 'number' && Number.isFinite(graceMs) && graceMs >= 0)) throw new TypeError('graceMs must be a non-negative number');
  if (!(typeof mergeUnknownTimeoutMs === 'number' && Number.isFinite(mergeUnknownTimeoutMs) && mergeUnknownTimeoutMs > 0)) throw new TypeError('mergeUnknownTimeoutMs must be a positive number');
  if (lockRenewMinMs > lockTtlMs / 2) throw new TypeError(`lockRenewMinMs (${lockRenewMinMs}) must be <= lockTtlMs / 2 (${lockTtlMs / 2}), otherwise the lock can expire before its first renewal`);
  await mkdir(workRoot, { recursive: true });
  const store = await createStateStore({ workRoot, now, leaseTtlMs, heartbeatTimeoutMs });
  // Per-role candidates with fallback and interval probing (#309); without a candidate table the developer runs as before.
  const candidateRouter = candidates && createCandidateRouter({ candidates, now, probeIntervalMs, records: loadCandidateRecords(workRoot) });
  const ruleFiles = ['.agents/skills/roundtable-work/prompts/roles/chief.md', '.agents/skills/roundtable-work/prompts/roles/reviewer.md', `${IN_REPO_DIR}/policy.md`];
  const ruleRoot = repoRoot ?? workRoot;
  const ruleContents = await Promise.all(ruleFiles.map((path) => readFile(resolve(ruleRoot, path)).catch((error) => {
    if (error.code === 'ENOENT') return Buffer.alloc(0);
    throw error;
  })));
  const rulesFingerprint = createHash('sha256').update(Buffer.concat(ruleContents.flatMap((bytes, i) => [Buffer.from(`${ruleFiles[i]}\0${bytes.length}\0`), bytes]))).digest('hex');
  const lock = await acquireLock({ lockPath: await store.confinement.resolve('state', 'rtd.lock.d'), repoRoot: workRoot, owner, now, ttlMs: lockTtlMs });
  if (!lock.acquired) return { status: 'locked', holder: lock.holder, reason: lock.reason };
  store.setEpoch(lock.epoch); // fence every state write by the lock epoch (R4)
  store.setFence({ highWater: () => lock.anchorHighWater() }); // and by the anchor high-water mark, not the state file

  // Best effort: a reflection failure never fails the wake. No marker is written, so a later wake may retry the event.
  const reflectEvent = async ({ kind, attempt, role = 'chief', issue, reason }) => {
    if (!memory) return;
    try {
      await reflectOnce({ store: memory.store, provider: memory.provider, role, event: { id: `${issue}:${kind}:${attempt}`, type: kind, issue, reason } });
    } catch { /* best effort: nothing else is recorded */ }
  };

  // Set when a timed-out handler did not settle within graceMs: lock and issue lease stay renewed until it settles.
  let abandonedHandler = false;
  let finishPass;
  const passFinished = new Promise((resolve) => { finishPass = resolve; });
  // Lock-loss state is shared by the whole pass: queue reading, every wake and every handler.
  let lockLost = false;
  const abort = new AbortController();
  const markLost = () => { lockLost = true; abort.abort(new Error('single-flight lock lost')); };
  const refreshLock = async () => {
    if (!lockLost) {
      let ok = false;
      try { ok = await lock.refresh(); } catch { /* an unusable lock counts as lost */ }
      if (!ok) markLost();
    }
    return !lockLost;
  };
  // Renew the lock on an unref'd timer; the returned function stops it and waits for a renewal in flight.
  const startRenewal = () => {
    let renewing = null;
    const timer = setInterval(() => {
      if (renewing || lockLost) return;
      renewing = refreshLock().finally(() => { renewing = null; });
    }, Math.max(lockRenewMinMs, Math.floor(lockTtlMs / 3)));
    timer.unref();
    return async () => { clearInterval(timer); await renewing; };
  };

  // Serialize claim admission and merge/recovery decisions within this lock epoch.
  let admissionTail = Promise.resolve();
  const exclusive = async (fn) => {
    const previous = admissionTail;
    let release;
    admissionTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await fn(); } finally { release(); }
  };
  const monitorId = 'rt-main-monitor';
  const readMonitor = async () => (await store.load(monitorId)).mainMonitor ?? (autoMerge?.pause ? await autoMerge.pause.get({ epoch: lock.epoch }) : null);
  const writeMonitor = async (value) => {
    // Keep the built-in hold even if a later pass omits the optional injected backend.
    if (value === null && autoMerge?.pause) await autoMerge.pause.put(null, { epoch: lock.epoch });
    await store.update(monitorId, (s) => { s.mainMonitor = value; });
    if (value !== null && autoMerge?.pause) await autoMerge.pause.put(value, { epoch: lock.epoch });
  };
  const gateStore = {
    get: async (issue) => { const record = (await store.load(issue)).gateRecord; return record?.rulesFingerprint === rulesFingerprint ? record : undefined; },
    put: async (issue, record) => { await store.update(issue, (s) => { s.gateRecord = { ...record, rulesFingerprint }; }); },
  };
  const validContext = (context) => context && typeof context.highRisk === 'boolean' && Array.isArray(context.changedFiles) && context.changedFiles.every((f) => typeof f === 'string') && context.pr != null;
  const ensureLive = async (signal = abort.signal) => { if (signal.aborted || !(await refreshLock()) || signal.aborted) throw new Error('phase aborted or lock lost'); };
  const monitorMain = async (signal = abort.signal) => {
    const record = await readMonitor();
    if (!record) return false;
    if (record.stage === 'merging') return resolveUnknownMerge(record, signal);
    return monitorMerged(record, signal);
  };

  /**
   * Resolve a `stage:'merging'` marker from the live pull request. The marker is published immediately before
   * the squash, so a transient `squashMerge` error or a crash before the post-merge write leaves an unknown
   * outcome: resolve it instead of pausing every claim and merge until somebody edits state by hand.
   */
  const resolveUnknownMerge = async (record, signal) => {
    await ensureLive(signal);
    if (!Number.isSafeInteger(record.pr) || record.pr < 1) {
      // A legacy marker names no pull request: it cannot be resolved, so it must be reported, not ignored.
      return await escalateUnknownMerge(record, 'the pre-merge marker carries no pull request number', signal);
    }
    let live;
    try {
      live = await autoMerge.github.getPullRequest(record.pr);
      if (!live || typeof live !== 'object' || Array.isArray(live)) throw new Error('getPullRequest returned a malformed result');
    } catch (err) {
      return await retainUnknownMerge(record, `pull request #${record.pr} could not be read: ${err?.message ?? err}`, signal);
    }
    if (!(live.state === 'merged' || live.merged === true)) {
      // Only an explicit known-unmerged state clears the hold: a provider built to the documented field set
      // reports `closed` for a merged pull request, so `closed` alone is ambiguous and must keep the hold.
      if (!(live.state === 'open' || (live.state === 'closed' && live.merged === false))) {
        return await retainUnknownMerge(record, `pull request #${record.pr} has an unrecognized or malformed state`, signal);
      }
      // Still open, or explicitly closed without a merge: the squash did not land. Clearing is safe because the
      // merge entry point revalidates every gate and the live pull request immediately before any retry.
      await ensureLive(signal);
      await writeMonitor(null);
      return false;
    }
    if (typeof live.mergeCommit === 'string' && /^[0-9a-f]{7,40}$/i.test(live.mergeCommit)) {
      // The merge landed: continue as if the post-merge write had happened, so a red main still reverts.
      await ensureLive(signal);
      const next = { stage: 'monitoring', mergeCommit: live.mergeCommit };
      await writeMonitor(next);
      return await monitorMerged(next, signal);
    }
    let status;
    try { status = await autoMerge.github.mainStatus(); } catch (err) {
      return await retainUnknownMerge(record, `pull request #${record.pr} is merged but main status is unavailable: ${err?.message ?? err}`, signal);
    }
    if (!status || !['green', 'red', 'pending'].includes(status.status) || typeof status.head !== 'string' || !status.head) {
      return await retainUnknownMerge(record, `pull request #${record.pr} is merged but main status is malformed`, signal);
    }
    if (status.status === 'green') {
      // Merged, no usable merge commit, main green: there is nothing to revert, so the hold can go.
      await ensureLive(signal);
      await writeMonitor(null);
      return false;
    }
    return await escalateUnknownMerge(record, `pull request #${record.pr} is merged but the provider returned no merge commit and main is ${status.status}`, signal);
  };

  /**
   * Keep the hold for one more pass and count the failure in the marker. Escalation happens once a bounded age
   * (or a small attempt count) is reached; an already reported outcome never escalates again.
   */
  const retainUnknownMerge = async (record, reason, signal) => {
    await ensureLive(signal);
    const since = Number.isFinite(record.since) ? record.since : now();
    const attempts = (Number.isSafeInteger(record.attempts) && record.attempts > 0 ? record.attempts : 0) + 1;
    const reported = record.escalation?.inFlight === true || record.escalation?.done === true;
    const next = { ...record, since, attempts, lastError: reason };
    await writeMonitor(next);
    if (reported || !(now() - since >= mergeUnknownTimeoutMs || attempts >= MERGE_UNKNOWN_MAX_ATTEMPTS)) return true;
    return await escalateUnknownMerge(next, reason, signal);
  };

  /**
   * Report an unresolved merge outcome exactly once. The in-flight marker is persisted before the effect, so a
   * crash between the two writes leaves an explicit hold instead of creating a second issue on the next pass
   * (the same discipline `once()` uses for recovery effects). Only labels that exist in the repository are used.
   */
  const escalateUnknownMerge = async (record, reason, signal) => {
    const current = (await readMonitor()) ?? record;
    if (current.escalation?.inFlight === true || current.escalation?.done === true) return true; // already reported
    await ensureLive(signal);
    const pr = Number.isSafeInteger(current.pr) && current.pr > 0 ? current.pr : null;
    await writeMonitor({ ...current, escalation: { inFlight: true, at: now(), reason } });
    // A stale epoch must not perform an effect whose hold a successor already clears, so re-check liveness
    // after persisting the in-flight marker: the marker stays durable, the effect waits for a live lock.
    await ensureLive(signal);
    const created = await autoMerge.github.createIssue({
      title: `Manual merge-outcome check required for ${pr === null ? 'the auto-merge monitor' : `pull request #${pr}`}`,
      labels: ['type:bug', 'rt:self'],
      // Policy: never echo provider/error text, host paths, or URLs into an issue. The diagnostic stays in
      // the durable marker (`lastError`); only fixed category text, the PR number, the gated head/tree and the
      // recovery command are published.
      body: 'The auto-merge monitor found a pre-merge marker whose squash outcome could not be resolved automatically: '
        + 'the pull request was unreadable or malformed, the main branch status was unavailable or inconsistent, '
        + 'or a legacy marker had no pull request number. '
        + 'Claims and merges stay paused until the outcome is checked by hand. '
        + `Pull request: ${pr === null ? 'unknown (legacy marker)' : `#${pr}`}; gated head: ${current.head ?? 'unknown'}; tree: ${current.tree ?? 'unknown'}. `
        + 'After checking the pull request and main, clear the hold with `rtd.mjs --work-root DIR --providers MODULE --clear-main-pause`.',
    });
    await ensureLive(signal);
    await writeMonitor({ ...current, escalation: { done: true, at: now(), reason, issue: Number.isSafeInteger(created?.number) ? created.number : null } });
    return true;
  };

  // Post-merge monitoring: green main (after any revert) clears the hold; a red main at the merge commit drives
  // the revert path; anything else keeps the hold.
  const monitorMerged = async (initial, signal) => {
    let record = initial;
    await ensureLive(signal);
    const status = await autoMerge.github.mainStatus();
    if (!status || !['green', 'red', 'pending'].includes(status.status) || typeof status.head !== 'string' || !status.head) throw new Error('provider github.mainStatus returned an invalid status');
    // Publish an in-flight marker before every external recovery effect. A crash or error leaves
    // an explicit hold rather than repeating an action whose outcome is unknown.
    const once = async (key, effect) => {
      record = await readMonitor();
      const step = record.recovery?.[key];
      if (step?.done) return step.value;
      if (step?.inFlight) throw Object.assign(new Error(`Recovery ${key} outcome is unknown; main remains paused`), { code: 'RT_RECOVERY_UNKNOWN', recoveryStep: key });
      record.recovery ??= {};
      record.recovery[key] = { inFlight: true };
      await writeMonitor(record);
      await ensureLive(signal);
      const value = await effect();
      if (value == null) throw new Error(`Recovery ${key} returned no result; main remains paused`);
      record = await readMonitor();
      record.recovery[key] = { done: true, value };
      await writeMonitor(record);
      return value;
    };
    const notifyUnknown = async (key, reason) => {
      record = await readMonitor();
      record.recovery ??= {};
      const legacy = record.recovery.intervention;
      // Older records have one notification; its reason identifies the associated effect.
      const legacyKey = /^Recovery (revert|pullRequest|issue|revertMerged) outcome is unknown;/.exec(legacy?.reason ?? '')?.[1];
      if (legacy && !legacyKey && !legacy.done) throw new Error('Recovery notification outcome is unknown; human intervention required to inspect the external issue before resuming');
      const intervention = record.recovery.interventions?.[key] ?? (legacyKey === key ? legacy : null);
      if (intervention && !intervention.done) throw new Error('Recovery notification outcome is unknown; human intervention required to inspect the external issue before resuming');
      if (intervention) return;
      record.recovery.interventions ??= {};
      record.recovery.interventions[key] = { inFlight: true, reason };
      await writeMonitor(record);
      await ensureLive(signal);
      let issue;
      try {
        issue = await autoMerge.github.createIssue({
          title: `Human intervention required: recovery outcome unknown for ${record.mergeCommit.slice(0, 7)}`,
          labels: ['type:bug', 'rt:self'],
          body: `Human intervention required: recovery step \`${key}\` for auto-merge ${record.mergeCommit} has an unknown outcome. Main remains paused; inspect the external effect before resuming recovery.`,
        });
        if (issue == null) throw new Error('issue returned no result');
      } catch (cause) {
        throw new Error('Recovery notification outcome is unknown; human intervention required to inspect the external issue before resuming', { cause });
      }
      record = await readMonitor();
      record.recovery.interventions[key] = { done: true, value: issue, reason };
      await writeMonitor(record);
    };
    try {
      // Unknown effects must be resolved before status-based exits can clear or hide the hold.
      const legacy = record.recovery?.intervention;
      const legacyKey = /^Recovery (revert|pullRequest|issue|revertMerged) outcome is unknown;/.exec(legacy?.reason ?? '')?.[1];
      if (legacy && !legacy.done && !legacyKey) {
        throw new Error('Recovery notification outcome is unknown; human intervention required to inspect the external issue before resuming');
      }
      const unknownSteps = ['revert', 'pullRequest', 'issue', 'revertMerged']
        .filter((key) => record.recovery?.[key]?.inFlight && !record.recovery[key].done);
      for (const key of unknownSteps) {
        const notification = record.recovery?.interventions?.[key] ?? (legacyKey === key ? legacy : null);
        if (!notification || notification.done) await notifyUnknown(key, `Recovery ${key} outcome is unknown; main remains paused`);
      }
      if ((legacy && !legacy.done) || Object.values(record.recovery?.interventions ?? {}).some((item) => !item.done)) throw new Error('Recovery notification outcome is unknown; human intervention required to inspect the external issue before resuming');
      if (unknownSteps.length) return true;
      if (status.status === 'green' && (!record.recovery || record.recovery.revertMerged?.done)) {
        await ensureLive(signal);
        await writeMonitor(null);
        return false;
      }
      if (status.status !== 'red' || status.head !== record.mergeCommit) return true;
      notify?.({ event: 'main-red', key: record.mergeCommit });
      await recoverRedMain({ mergeCommit: record.mergeCommit, mainHead: status.head, mainRed: true, history: await autoMerge.github.mainHistory?.() ?? [],
      pause: { async claimsAndMerges() {} },
      git: { createRevert: (args) => once('revert', () => autoMerge.git.createRevert(args)), revertPlan: (args) => autoMerge.git.revertPlan(args) },
      github: {
        openRevertPullRequest: (args) => once('pullRequest', () => autoMerge.github.openRevertPullRequest(args)),
        createIssue: (args) => once('issue', () => autoMerge.github.createIssue(args)),
        requiredGreen: (...args) => autoMerge.github.requiredGreen(...args),
      },
      merge: { squash: async (pr) => {
        const current = await readMonitor();
        if (current.recovery?.revertMerged?.done) return current.recovery.revertMerged.value;
        const issue = current.recovery?.issue?.value?.number;
        if (!Number.isSafeInteger(issue) || issue < 1) throw new Error('Recovery issue number is required');
        const context = await autoMerge.context({ recovery: { pr, issue, mergeCommit: record.mergeCommit } });
        if (!validContext(context) || context.pr !== pr) throw new Error('Incomplete revert merge context');
        const mergeGithub = {
          getPullRequest: (...args) => autoMerge.github.getPullRequest(...args),
          requiredGreen: (...args) => autoMerge.github.requiredGreen(...args),
          squashMerge: (...args) => once('revertMerged', () => autoMerge.github.squashMerge(...args)),
        };
        const guardedGateStore = { ...gateStore, put: async (...args) => { await ensureLive(signal); return gateStore.put(...args); } };
        const squash = createTieredMerge({ ...mergeOptions, revertOf: record.mergeCommit, github: mergeGithub, gateState: guardedGateStore, store, pullRequestBody: pullRequestBodyClient(githubClient) });
        // The revert PR body is host-written; red-main recovery must not be blocked by the loop-PR `Closes #N` link check.
        const gated = await runGates({ ...context, issue: String(issue), gates: autoMerge.gates, localChecks, holdoutCommand, ci: autoMerge.github, github: autoMerge.github, state: guardedGateStore, store, merge: { squash }, models, routing, requireClosesLink: false });
        if (gated.status !== 'merged') throw new Error(`Revert ${gated.gate}: ${gated.reason}`);
        if (gated.result?.held) throw new Error(`${gated.result.mode} mode: revert merge not executed`);
        return gated.result;
      } },
      });
    } catch (error) {
      if (error?.code !== 'RT_RECOVERY_UNKNOWN') throw error;
      await notifyUnknown(error.recoveryStep, error.message);
      return true;
    }
    return true;
  };

  try {
    let read;
    const stopRenewal = startRenewal();
    try {
      const queueAbort = new AbortController();
      const guard = withTimeout(queueTimeoutMs, () => queueAbort.abort(new Error('queue provider timed out')));
      try {
        read = await Promise.race([readQueue(queue, { confinement: store.confinement, signal: queueAbort.signal, context: { store, client: githubClient } }), guard.timeout.then(() => {
          throw Object.assign(new Error(`queue provider did not settle within ${queueTimeoutMs} ms`), { code: 'RT_QUEUE_TIMEOUT' });
        })]);
      } finally { guard.clear(); }
    } finally {
      await stopRenewal();
    }
    const { items, skipped } = read;
    const rulesRequeued = new Set();
    for (const id of new Set([...items, ...skipped].map((item) => item.id).filter(Boolean))) {
      let state;
      try { state = await store.load(id); } catch (error) { if (error instanceof CorruptStateError) continue; throw error; }
      if (state.rulesFingerprint !== rulesFingerprint && state.status === 'stop'
        && state.lastEvent?.type === 'review_rejected' && state.lastEvent.ruleRelated === true) {
        await store.update(id, (current) => {
          current.status = 'queued'; current.checkpoint = null; current.attempts.developer = 0; current.attempts.wakes = 0;
          current.rulesFingerprint = rulesFingerprint;
          current.lastEvent = { type: 'rules_changed_requeue', at: now(), detail: state.lastEvent.type };
        });
        rulesRequeued.add(id);
      }
    }
    for (const id of rulesRequeued) {
      const index = skipped.findIndex((item) => item.id === id && item.reason === 'terminal');
      if (index >= 0) { skipped.splice(index, 1); items.push({ id, priority: 0, index: Number.MAX_SAFE_INTEGER }); }
    }
    // Lost while the queue was read: another pass may own the state now, so do not start any wake.
    if (lockLost || !(await refreshLock())) return { status: 'lock_lost', outcomes: [], skipped };
    const outcomes = [];
    if (autoMerge?.production) {
      const stopMonitorRenewal = startRenewal();
      let paused;
      try { paused = await exclusive(monitorMain); } finally { await stopMonitorRenewal(); }
      if (paused) return { status: 'ok', outcomes, skipped: [...skipped, ...items.map((item) => ({ id: item.id, reason: 'main_paused' }))] };
    } else if (await readMonitor()) {
      return { status: 'ok', outcomes, skipped: [...skipped, ...items.map((item) => ({ id: item.id, reason: 'main_paused' }))] };
    }
    if (githubClient) {
      const manager = await createWorktreeManager({ workRoot, repoRoot, baseBranch, now });
      // Best effort: a dirty or absent worktree is kept and logged; removal never throws into the pass.
      const removeWorktree = async (id) => {
        const result = await manager.remove(id).catch((error) => ({ removed: false, reason: error.message }));
        if (!result.removed) console.error(JSON.stringify({ event: 'worktree_cleanup', id, ...result }));
      };
      const coordinator = createClaimCoordinator({
        client: githubClient, stateRoot: await store.confinement.resolve('locks'), store,
        loadState: (id) => store.load(id), isStale: async (state) => store.staleness(state).stale,
        // The scheduler already holds the issue lock. Existing worktrees prevent new claims,
        // but a stale claimed issue must reuse its durable worktree.
        isInFlight: async (issue, state) => {
          const status = await manager.inspect(issue.id);
          const resumableWorktree = state.attempts.wakes > 0 && ['queued', 'waiting_person', 'out-of-scope'].includes(state.status);
          return !resumableWorktree && !(issue.labels ?? []).some((l) => (typeof l === 'string' ? l : l.name) === 'rt:running') && status.liveWorktree;
        },
        resume: async (issue, state) => {
          if (!state.claimPending) return;
          const comments = typeof githubClient.listComments === 'function' ? await githubClient.listComments(issue.number ?? issue.id) : issue.comments ?? [];
          if (!comments.some((comment) => String(comment.body ?? comment).includes(CLAIM_MARKER))) {
            const body = `${CLAIM_MARKER}\nClaimed by the roundtable loop (worker slot 1).`;
            // Looping daemons deliver the claim comment through the outbox at the end of the cycle.
            if (outbox) outbox.enqueue({ id: `claim:${issue.number ?? issue.id}`, kind: 'comment', issue: issue.number ?? issue.id, payload: { body } });
            else await githubClient.createComment(issue.number ?? issue.id, body);
          }
          await store.update(issue.id, (current) => { current.claimPending = false; });
        },
        beforeClaim: async (issue) => { await store.update(issue.id, (state) => { state.claimPending = true; }); },
        afterClaim: async (issue) => { await store.update(issue.id, (state) => { state.claimPending = false; }); },
        canResume: (state) => state.status === 'working' || (['queued', 'waiting_external'].includes(state.status) && (state.claimPending === true || state.attempts.wakes > 0)), now,
      });
      // Correct the managed labels of claimed issues to the state-derived projection (one store, one write path).
      for (const item of items) {
        if (!Array.isArray(item.labels) || !ledgerEntry(await store.load(item.id), 'claim')) continue;
        await projectLabels({ number: item.number ?? item.id, issue: { state: 'open', labels: item.labels }, client: githubClient, store, now });
      }
      const stopSchedulingRenewal = startRenewal();
      let scheduled;
      try { scheduled = await runWorkers({ issues: items, workRoot, repoRoot, workers, worktreeManager: manager, now,
        onSerialize: (event) => console.error(JSON.stringify({ event: 'serialize', ...event })),
        shouldStop: () => lockLost || abandonedHandler,
        prepare: async (item) => exclusive(async () => {
          if (await readMonitor()) { skipped.push({ id: item.id, reason: 'main_paused' }); return false; }
          if (lockLost || abandonedHandler || !(await refreshLock())) return false;
          let state = await store.load(item.id);
          if (state.pause && ['waiting_person', 'out-of-scope'].includes(state.status)) {
            const comments = typeof githubClient.listComments === 'function'
              ? await githubClient.listComments(item.number ?? item.id)
              : [];
            await resumeAfterOwnerReply({ issue: item, comments, store, client: githubClient, now });
            state = await store.load(item.id);
          }
          if (isTerminal(state.status)) {
            if (ABANDONED.has(state.status)) await removeWorktree(item.id);
            skipped.push({ id: item.id, reason: 'terminal' }); return false;
          }
          if (claimHold && !ledgerEntry(state, 'claim')) { skipped.push({ id: item.id, reason: 'resource_hold' }); return false; }
          const claim = await coordinator.tick([item]);
          if (!claim.claimed && !claim.resumed) { skipped.push(...claim.skipped); return false; }
          return true;
        }),
        run: async (item, worker) => {
          worker.signal.addEventListener('abort', markLost, { once: true });
          try {
            const outcome = await wakeGuarded({ ...item, worktree: worker.worktree });
            outcomes.push(outcome);
            if (outcome.merged === true || ABANDONED.has(outcome.status)) await removeWorktree(item.id);
          }
          finally { worker.signal.removeEventListener('abort', markLost); }
        },
      });
      } finally { await stopSchedulingRenewal(); }
      skipped.push(...scheduled.skipped);
      if (lockLost) return { status: 'lock_lost', outcomes, skipped, ...(abandonedHandler ? { abandonedHandler: true } : {}) };
      if (scheduled.failed.length) throw scheduled.failed[0].error;
    } else {
      for (const item of items) {
        if (await readMonitor()) { skipped.push({ id: item.id, reason: 'main_paused' }); continue; }
        const outcome = await wakeGuarded(item);
        outcomes.push(outcome);
        if (outcome.status === 'lock_lost') return { status: 'lock_lost', outcomes, skipped, ...(abandonedHandler ? { abandonedHandler: true } : {}) };
        if (abandonedHandler) break;
      }
    }
    return { status: 'ok', outcomes, skipped, ...(abandonedHandler ? { abandonedHandler: true } : {}) };
  } catch (err) {
    if (abandonedHandler && err !== null && typeof err === 'object') err.abandonedHandler = true;
    throw err;
  } finally {
    // release() reports false (never throws on a lost lock) when the epoch file is no longer ours; the
    // lease then simply expires. A failing release must not mask the pass result. An abandoned handler
    // retains the lock until it settles.
    if (!abandonedHandler) await lock.release().catch(() => false);
    finishPass();
  }

  // One issue with a corrupt state file must not abort the pass (R5): its outcome is `failed` / `corrupt_state`
  // and the file is left byte for byte. A write refused by the epoch fence means a successor owns the state:
  // that is a lost lock.
  async function wakeGuarded(item) {
    try {
      return await wake(item);
    } catch (err) {
      if (err instanceof StaleEpochError) {
        markLost();
        return { id: item.id, status: 'lock_lost', reason: 'lock_lost', decision: 'wait' };
      }
      if (err instanceof CorruptStateError) return { id: item.id, status: 'failed', reason: 'corrupt_state', decision: 'ask', detail: err.message };
      throw err; // other failures (e.g. a write error such as ENOSPC) still abort the pass: the lock is released
    }
  }

  async function wake(item) {
    const id = item.id;
    const out = (status, extra = {}) => ({ id, status, ...extra });
    const lost = () => out('lock_lost', { reason: 'lock_lost', decision: 'wait' });

    // First step, before `store.recover` or any other write: a lock lost since the last check (also in the
    // gap between two issues) must not let this process touch state its successor may own.
    if (!(await refreshLock())) return lost();

    const recovery = await store.recover(id);
    if (recovery.action === 'held') return out('held', { owner: recovery.owner });
    if (recovery.action === 'interrupted') {
      await store.update(id, (s) => { s.rulesFingerprint = rulesFingerprint; });
      return out('interrupted', { phase: recovery.resumePhase });
    }
    let state = await store.load(id);
    if (isTerminal(state.status)) return out(state.status, { skipped: true });

    if (state.attempts.wakes >= maxWakesPerIssue) {
      await store.update(id, (s) => { s.status = 'stop'; s.rulesFingerprint = rulesFingerprint; s.lastEvent = { type: 'wake_budget_exhausted', at: now() }; });
      return out('stop', { reason: 'wake_budget_exhausted', decision: 'stop' });
    }
    const lease = await store.acquireLease(id, owner);
    if (!lease.acquired) return out('held', { owner: lease.state.lease.owner });
    await store.bump(id, 'wakes');

    const finish = (status, cls, reason, decision, ruleRelated = false) =>
      store.update(id, (s) => { s.status = status; s.rulesFingerprint = rulesFingerprint; s.lastEvent = { type: cls, at: now(), ...(reason ? { detail: reason } : {}), ...(ruleRelated ? { ruleRelated: true } : {}) }; })
        .then(() => out(status, { class: cls, reason, decision }));
    // Counts a failed developer round toward the fallback chain; true when the chain is exhausted.
    const countFallbackFailure = async (next) => {
      if (!fallbackChain) return false;
      const from = next.fallback?.index ?? 0;
      const chain = nextChainIndex({ chain: fallbackChain, index: from, failures: (next.fallback?.failures ?? 0) + 1 });
      if (chain.exhausted) return true;
      await store.update(id, (s) => { s.fallback = { index: chain.index, failures: chain.failures }; });
      if (chain.index !== from) await recordUsageRow(workRoot, { issue: id, role: 'developer', event: 'fallback_switch', from: fallbackChain[from], to: fallbackChain[chain.index], at: now(), inputTokens: 0, outputTokens: 0, wallMs: 0, cost: 0 });
      return false;
    };

    try {
      let phase = PHASES[PHASES.indexOf(state.checkpoint?.phase ?? null) + 1] ?? PHASES[0];
      // retryDeveloper persists the counter before the stop status. A crash between those writes
      // must not start another developer attempt, while later checkpointed phases may still resume.
      if (phase === 'developing' && state.attempts.developer >= maxDeveloperAttempts) {
        return await finish('stop', 'developer_budget_exhausted', 'developer_budget_exhausted', 'stop');
      }
      for (;;) {
        // After a lost lock nothing is written for this issue: not even beginPhase (the wake's first step and
        // the check after each handler already ran a real refresh, this only reads the shared flag).
        if (lockLost) return lost();
        // Chosen before the phase begins: development is never handed to Chief, and a rework goes to the fixer role.
        const role = phase === 'developing' ? implementerRole({ routing, rework: (await store.load(id)).attempts.developer > 0 }) : undefined;
        if (role?.stop) return await finish('stop', role.stop, role.stop, 'stop');
        if (phase === 'developing' && preDispatch) {
          const check = await preDispatch({ item, state, worktree: item.worktree ?? repoRoot });
          if (!check.ok) return await finish('stop', 'predispatch_failed', check.reason, 'stop');
        }
        await store.beginPhase(id, phase);
        if (!(await refreshLock())) return lost();
        state = await store.load(id);
        // Closed when the race between the handler and its timeout ends: a handler that is still running (it only
        // got a signal) can no longer write anything for this issue.
        let closed = false;
        const heartbeat = async () => {
          if (closed) throw new Error('phase closed');
          if (lockLost) throw new Error('single-flight lock lost');
          await store.heartbeat(id, owner);
          if (!(await refreshLock())) throw new Error('single-flight lock lost');
        };
        const recordArtifacts = async (artifacts) => {
          if (closed) throw new Error('phase closed');
          if (lockLost) throw new Error('single-flight lock lost');
          return store.recordArtifacts(id, artifacts);
        };

        // Renew the lock while the handler runs, so a quiet handler never lets the lease expire.
        const stopRenewal = startRenewal();
        let leaseRenewal = null;
        const leaseTimer = setInterval(() => {
          if (!leaseRenewal && !lockLost) {
            leaseRenewal = store.heartbeat(id, owner).catch(() => {}).finally(() => { leaseRenewal = null; });
          }
        }, Math.max(1, Math.floor(leaseTtlMs / 3)));
        leaseTimer.unref();
        const stopPhaseRenewal = async () => {
          clearInterval(leaseTimer);
          await leaseRenewal;
          await stopRenewal();
        };

        let step;
        let phaseTimedOut = false;
        let running;
        const phaseAbort = new AbortController();
        const signal = AbortSignal.any([abort.signal, phaseAbort.signal]);
        // The expected SHA is fixed per step: a later call cannot substitute its own head for the transition target.
        const checkObservation = async (item, phase, step) => {
          if (!observationClients) return { allowed: false, mismatches: [{ reason: 'observation_clients_missing' }] };
          let expectedSha = step?.expectedSha;
          if (typeof observationClients.expectedSha === 'function') {
            expectedSha ??= await observationClients.expectedSha({ item, phase, step, expectedSha });
          }
          return observeAndCheckTransition({ clients: observationClients, issue: item, expectedSha, phase });
        };
        const requireObservation = async (item, phase, step) => {
          const observation = await checkObservation(item, phase, step);
          if (!observation.allowed) {
            const reason = `observation_failed:${observation.mismatches.map((m) => m.reason).join(',')}`;
            await store.update(id, (s) => { s.status = 'waiting_external'; s.lastEvent = { type: 'observation_failed', at: now(), detail: reason }; });
            const error = new Error(reason);
            error.observation = observation;
            throw error;
          }
          return observation;
        };
        const guard = withTimeout(phaseTimeoutMs, () => phaseAbort.abort(new Error('phase timed out')));
        try {
          running = Promise.resolve().then(async () => {
            const routeType = { developing: 'development', testing: 'verification', reviewing: 'review', finalizing: 'chief' }[phase];
            const call = (extra, candidate) => handler({ item, phase, stage: STAGE[phase], role, state, heartbeat, recordArtifacts, signal, routing,
              ...(candidate ? { candidate, model: candidate.model } : modelRouter ? { model: modelRouter(routeType) } : {}), ...extra });
            if (planGate && phase === 'developing') await runPlanGate(call, store, id);
            let result;
            if (fallbackChain && phase === 'developing') result = await call({}, fallbackChain[Math.min(state.fallback?.index ?? 0, fallbackChain.length - 1)]);
            else if (candidateRouter && phase === 'developing') {
              // The developer round runs over the candidates; a quota wait leaves the round open and writes the due timer.
              const cont = state.continuation ?? openContinuation();
              const round = await runRound({ router: candidateRouter, role, cont, kind: state.attempts.developer > 0 ? 'fix' : 'implement', timers: openTimers(workRoot, { stateDir: daemonStatePaths(workRoot).stateDir }),
                timerId: `wait:${id}:developer`, event: { kind: 'heartbeat', issue: Number(id), payload: { wait: 'quota' } },
                probe: probe && ((candidate) => probe({ item, candidate })), worker: (candidate) => call({}, candidate) });
              saveCandidateRecords(workRoot, candidateRouter.unavailable());
              if (round.author === 'chief') cont.rounds.at(-1).executors.at(-1).independent = false;
              await store.update(id, (s) => { s.continuation = cont; });
              result = round.class === 'quota_wait' ? { quotaWait: true } : round;
            } else result = await call({});
            // A present but unparsable finalizing DECISION gets one re-ask in the same session; a missing one keeps its existing meaning.
            const raw = result?.decisionFile ?? result?.decision;
            if (phase === 'finalizing' && raw !== undefined && !state.pendingDecision && !parsesAsDecision(raw)
              && classify({ ...result, stage: STAGE[phase] }).class === 'ok') result = await call({ reask: { prompt: DECISION_REASK } });
            if (phase !== 'finalizing' || !autoMerge || (result?.decisionFile ?? result?.decision) !== undefined || classify({ ...result, stage: STAGE[phase] }).class !== 'ok') return result;
            const executeMerge = async () => {
              if (await readMonitor()) throw new Error('Main is paused');
              let context = await autoMerge.context({ item, state, result, signal });
              // A stacked pull request waits until every upstream merged, on every merge path; then its base is retargeted before the catch-up.
              const stack = await stackStatus(autoMerge.github, context.pr);
              if (stack.stacked && !stack.ready) return { ...result, mergeHold: { gate: 'stack', reason: `pull request #${context.pr} waits for its upstream pull requests to merge` } };
              if (baseSync && item.worktree) {
                const sync = await syncWithBase({ path: item.worktree, id, base: baseBranch, ...(stack.stacked ? { github: autoMerge.github, pr: context.pr } : {}) });
                if (sync.stop) return { ...result, retryableGateFailure: true, retryFinding: { reason: `base sync ${sync.stop}`, fix: `merge origin/${baseBranch} into the issue branch, resolve the conflict, and push` }, exitCode: 1, output: `base sync ${sync.stop}: merging ${baseBranch} into the issue branch failed; nothing pushed` };
                context = await autoMerge.context({ item, state, result, signal }); // the catch-up moved the head
              }
              if (!validContext(context)) throw new Error('Incomplete merge context');
              // Whether the provider's squashMerge already resolved. Everything before it stays fail-closed;
              // everything after it is bookkeeping, and must never turn a real merge into a finalize failure.
              let mergeHappened = false;
              const gateState = {
                get: async (issue) => { const record = (await store.load(issue)).gateRecord; return record?.rulesFingerprint === rulesFingerprint ? record : undefined; },
                put: async (issue, record) => {
                  if (signal.aborted) throw new Error('phase aborted');
                  await store.update(issue, (s) => { s.gateRecord = { ...record, rulesFingerprint }; });
                },
              };
              const mergeGithub = {
                getPullRequest: (...args) => autoMerge.github.getPullRequest(...args),
                requiredGreen: (...args) => autoMerge.github.requiredGreen(...args),
                squashMerge: async (...args) => {
                  if (signal.aborted || !(await refreshLock()) || signal.aborted) throw new Error('phase aborted or lock lost');
                  // Self-describing pre-merge marker: a later pass resolves it from the live pull request when the
                  // squash errors out or this process dies before the post-merge write.
                  if (autoMerge.production) await writeMonitor({ stage: 'merging', pr: context.pr, head: context.head, tree: context.tree, since: now() });
                  const merged = await autoMerge.github.squashMerge(...args);
                  // Only after this point has main changed; the caller finishes the merge bookkeeping separately.
                  mergeHappened = true;
                  return merged;
                },
              };
              const squash = createTieredMerge({ ...mergeOptions, github: mergeGithub, gateState, store, pullRequestBody: pullRequestBodyClient(githubClient) });
              const guardedSquash = async (...args) => {
                if (signal.aborted || !(await refreshLock())) throw new Error('phase aborted or lock lost');
                await requireObservation(item, phase, result);
                return squash(...args);
              };
              let gated;
              try {
                await requireObservation(item, 'pre-gates', result);
                gated = await runGates({ ...context, ...(await triageGate(workRoot, repoRoot, id, context.head, commitTime)), issue: id, ownerRun: hasOwnerRun(item), gates: autoMerge.gates, localChecks, holdoutCommand, ci: autoMerge.github, github: autoMerge.github, state: gateState, store, merge: { squash: guardedSquash }, models, routing, modelRouter, usageRows: (await loadUsageLedger(workRoot, id)).rows, precondition: createReviewPrecondition({ clients: observationClients, issue: item, github: autoMerge.github }) });
              } catch (error) {
                if (error?.observation) return { ...result, mergeHold: { gate: 'observation', reason: error.message } };
                throw error;
              }
              if (gated.status !== 'merged') {
                // A hold merged nothing and has no side effect to repeat: hand it back to the wake loop so the
                // issue waits instead of failing closed. The passed gates are already persisted, so the next
                // wake resumes at finalizing and reuses them (only live CI and the safety approval are rechecked).
                if (gated.hold === true) return { ...result, mergeHold: { gate: gated.gate, reason: gated.reason } };
                if (gated.retryable === true) return { ...result, retryableGateFailure: true, retryFinding: { reason: gated.reason, fix: gated.fix }, exitCode: 1, output: `${gated.gate}: ${gated.reason}` };
                // A genuine gate failure (an explicit not-pass verdict, or a merge entry point rejection such as
                // a stale head or a changed safety-file set) stays fail-closed: interrupted, decision ask.
                throw new Error(`${gated.gate}: ${gated.reason}`);
              }
              if (!mergeHappened && gated.result?.held) return { ...result, mergeHold: { gate: 'merge-mode', reason: `${gated.result.mode} mode: merge not executed` } };
              if (!mergeHappened) throw new Error('Merge entry point reported a merge without a provider squash result');
              // Post-merge bookkeeping. The squash already happened, so a failure here must not fail this wake:
              // the issue is delivered and the failure is kept as a non-fatal detail. Main protection is taken
              // from what was already written and is never weakened: an unusable mergeCommit leaves the
              // `{stage:'merging'}` record (main stays paused, no invented SHA), and a failed mainStatus leaves
              // `{stage:'monitoring', mergeCommit}`, so a later pass retries monitoring/recovery instead of
              // squashing the same pull request again.
              let mergeMonitorError;
              if (autoMerge.production) {
                try {
                  const mergeCommit = gated.result?.mergeCommit;
                  if (typeof mergeCommit !== 'string' || !/^[0-9a-f]{7,40}$/i.test(mergeCommit)) throw new Error('provider github.squashMerge must return mergeCommit SHA; main remains paused');
                  await writeMonitor({ stage: 'monitoring', mergeCommit });
                  await monitorMain(signal);
                } catch (err) {
                  mergeMonitorError = `merge monitor: ${err?.message ?? err}`;
                }
              }
              notify?.({ event: 'pr-merged', issue: id, key: context.pr });
              notify?.({ event: 'issue-merged', issue: id, key: id });
              // a merged step is never a hold, whatever the handler returned
              return { ...result, mergeHold: null, merged: true, ...(mergeMonitorError ? { mergeMonitorError } : {}) };
            };
            return autoMerge.production ? exclusive(executeMerge) : executeMerge();
          });
          running.catch(() => {}); // a handler that settles after its timeout must not become an unhandled rejection
          const returned = await Promise.race([running, guard.timeout.then(() => TIMED_OUT)]);
          phaseTimedOut = returned === TIMED_OUT;
          step = phaseTimedOut
            ? { exitCode: null, timedOut: true, output: `handler did not settle within ${phaseTimeoutMs} ms` }
            // Anything but a plain object (undefined, null, a primitive, an array) is a failed result, never success.
            : returned !== null && typeof returned === 'object' && !Array.isArray(returned)
              ? { ...returned }
              : { exitCode: null, output: 'handler returned no result' };
        } catch (err) {
          // A path escape from the handler's own recordArtifacts() is a scope problem, not a developer failure.
          step = err instanceof PathEscapeError
            ? { scopeMismatch: true, output: `handler error: ${err.message}` }
            : { exitCode: 1, output: `handler error: ${err?.message ?? err}` };
        } finally {
          closed = true;
          guard.clear();
          // The abandoned handler gets a bounded grace period to settle before anything else happens (the lease is
          // released after this, and no retry starts in this wake); the lock stays renewed meanwhile.
          // If it still has not settled, retain renewal until the handler actually ends.
          if (phaseTimedOut && !(await settleWithin(running, graceMs))) {
            abandonedHandler = true;
            // Keep ownership until both the handler and the pass have finished writing state.
            void running.then(() => {}, () => {}).then(async () => {
              await passFinished;
              await stopPhaseRenewal();
              if (!lockLost) await store.releaseLease(id, owner).catch(() => {});
              await lock.release().catch(() => false);
            });
          } else await stopPhaseRenewal();
        }
        if (lockLost || !(await refreshLock())) return lost();
        // A quota wait of the developer round: no attempt is spent; the round stays open and the timer resumes it.
        if (step.quotaWait) return await finish('waiting_external', 'quota_wait', 'quota', 'wait');
        try {
          await store.recordArtifacts(id, step.artifacts);
        } catch (err) {
          if (!(err instanceof PathEscapeError)) throw err;
          step.scopeMismatch = true;
        }

        // A Chief-authored implementation is refused fail-closed under the default no-implementation policy.
        const verdict = classify({ ...step, stage: STAGE[phase], scopeMismatch: step.scopeMismatch || (phase === 'developing' && chiefAuthored({ author: step.author, chiefImplements })) });
        const { class: cls, reason } = verdict;

        // Checked before the ok/finalize_failure branches: a gate hold is neither success nor failure. Nothing
        // was merged (so main is not paused and no squash ran), the checkpoint still points at the last
        // completed phase (finalizing resumes), `recovery` is untouched, no developer retry is spent and the
        // persisted gateRecord survives for the next wake.
        if (phase === 'finalizing' && autoMerge && step.mergeHold) {
          return await finish('waiting_external', 'finalize_hold', `${step.mergeHold.gate}: ${step.mergeHold.reason}`, 'wait');
        }

        if (cls === 'ok' || cls === 'review_passed') {
          const decision = state.pendingDecision?.decision ?? step.decisionFile ?? step.decision;
          if (phase === 'finalizing' && decision !== undefined) {
            const observation = await checkObservation(item, phase, step);
            if (!observation.allowed) {
              const reason = `observation_failed:${observation.mismatches.map((m) => m.reason).join(',')}`;
              await store.update(id, (s) => { s.status = 'waiting_external'; s.lastEvent = { type: 'observation_failed', at: now(), detail: reason }; });
              return out('waiting_external', { class: 'observation_failed', reason, decision: 'wait', observation });
            }
            const decisionResult = await applyDecision({ decision, issue: item, store, client: githubClient, repoRoot: item.worktree ?? repoRoot, now,
              escalationAdapter, modelRouter, maxEscalationAttempts });
            if (isTerminal(decisionResult.status)) await store.update(id, (s) => { s.rulesFingerprint = rulesFingerprint; });
            return out(decisionResult.status, { class: 'decision', decision: decisionResult.decision });
          }
          if (!(phase === 'finalizing' && autoMerge && step.merged === true)) {
            const observation = await checkObservation(item, phase, step);
            if (!observation.allowed) {
              const reason = `observation_failed:${observation.mismatches.map((m) => m.reason).join(',')}`;
              await store.update(id, (s) => { s.status = 'waiting_external'; s.lastEvent = { type: 'observation_failed', at: now(), detail: reason }; });
              return out('waiting_external', { class: 'observation_failed', reason, decision: 'wait', observation });
            }
          }
          // The optional e2e stage runs on the final head after review passes; a failure returns the line to execute.
          if (phase === 'reviewing') {
            const e2eRun = await runE2e({ exec: (command, opts) => e2eExec(command, { ...opts, cwd: item.worktree ?? repoRoot }),
              head: e2eConfig.e2e?.command ? await observationClients.git.head(item) : null, config: e2eConfig });
            if (e2eRun.skipped) await store.append(id, { id: 'e2e', type: 'skipped', detail: e2eRun.skipped });
            else if (!e2eRun.ok) {
              const next = await store.retryDeveloper(id, 'e2e_failure', 'e2e failed on the final head');
              if (await countFallbackFailure(next)) return await finish('stop', cls, 'fallback_chain_exhausted', 'stop');
              if (next.attempts.developer >= maxDeveloperAttempts) return await finish('stop', cls, 'developer_budget_exhausted', 'stop');
              await reflectEvent({ kind: 'fix', attempt: next.attempts.developer, role, issue: id, reason: 'e2e_failure' });
              phase = PHASES[0];
              continue;
            }
          }
          if (fallbackChain && phase === 'reviewing') await store.update(id, (s) => { s.fallback = { ...s.fallback, failures: 0 }; });
          await store.checkpoint(id, phase, { changedFiles: step.changedFiles });
          // A post-merge monitor/bookkeeping failure is recorded as a detail, never as a failed wake.
          if (phase === 'finalizing') {
            notify?.({ event: 'issue-closed', issue: id, key: id });
            const done = await finish('done', cls, autoMerge ? step.mergeMonitorError : undefined, 'done');
            await reflectEvent({ kind: 'done', attempt: state.attempts.wakes, issue: id, reason: cls });
            return { ...done, ...(step.merged === true && { merged: true }) };
          }
          phase = PHASES[PHASES.indexOf(phase) + 1];
        } else if (verdict.consumesDeveloperRetry) {
          // One durable write: counter, checkpoint reset and event, so a crash cannot split them.
          // After a phase timeout the abandoned handler may still be running: never start the retry in this wake.
          const next = await store.retryDeveloper(id, cls, reason, { ...(phaseTimedOut ? { suspendPhase: phase } : {}), retryFinding: step.retryFinding });
          if (await countFallbackFailure(next)) return await finish('stop', cls, 'fallback_chain_exhausted', 'stop');
          if (next.attempts.developer >= maxDeveloperAttempts) return await finish('stop', cls, 'developer_budget_exhausted', 'stop', verdict.ruleRelated === true);
          await reflectEvent({ kind: 'fix', attempt: next.attempts.developer, role, issue: id, reason });
          if (phaseTimedOut) return out('queued', { class: cls, reason, decision: 'wait', phase: PHASES[0] });
          phase = PHASES[0];
        } else if (cls === 'finalize_failure') {
          // Finalizing may already have had external side effects: never re-run it automatically.
          await store.markInterrupted(id, phase, cls);
          await store.update(id, (s) => { s.rulesFingerprint = rulesFingerprint; });
          await reflectEvent({ kind: 'gate_fail', attempt: state.attempts.wakes, issue: id, reason });
          return out('interrupted', { class: cls, reason, decision: 'ask', phase });
        } else if (cls === 'reviewer_unavailable') {
          // A reviewer outage is not work done by this wake: refund the wake and count only the reviewer budget.
          const next = await store.update(id, (s) => { s.attempts.reviewerUnavailable += 1; s.attempts.wakes -= 1; });
          if (next.attempts.reviewerUnavailable >= maxReviewerUnavailable) return await finish('stop', cls, 'reviewer_unavailable_budget_exhausted', 'stop');
          return await finish('waiting_external', cls, reason, 'wait');
        } else if (cls === 'quota_wait') {
          return await finish('waiting_external', cls, reason, 'wait');
        } else if (cls === 'human_block') {
          notify?.({ event: 'blocked', issue: id, key: `${id}:${state.attempts.wakes}` });
          return await finish('waiting_person', cls, reason, 'ask');
        } else {
          return await finish('out-of-scope', cls, reason, 'ask');
        }
      }
    } finally {
      // After a lost lock another process owns the state: write nothing. Our lease simply expires. The same goes
      // for an abandoned handler: its renewal continues until the handler settles.
      if (!lockLost && !abandonedHandler) await store.releaseLease(id, owner).catch((err) => { if (err instanceof StaleEpochError) markLost(); });
    }
  }
}

const TIMED_OUT = Symbol('timed out');

/**
 * Refusal reason when a `--exclusive-with` pid file names another loop: the file holds no positive integer pid, or the
 * pid is alive (`kill(pid, 0)` succeeds or fails with EPERM). Null when this run may start. A missing file means no holder.
 */
export async function exclusiveRefusal(pidfile) {
  let text;
  try { text = await readFile(pidfile, 'utf8'); } catch (error) { return error.code === 'ENOENT' ? null : 'cannot read the pid file'; }
  const digits = text.trim();
  const pid = Number(digits);
  if (!/^\d+$/.test(digits) || !Number.isSafeInteger(pid) || pid < 1) return 'the pid file does not hold a positive integer pid';
  try { process.kill(pid, 0); } catch (error) { if (error.code !== 'EPERM') return null; }
  return `pid ${pid} is alive`;
}

/**
 * Operator recovery path: clear a stale main hold left by the auto-merge monitor (see `monitorMain`).
 *
 * Takes the same single-flight lock as a pass (`EXIT_LOCKED` / `{ status:'locked' }` when another pass holds it),
 * writes through the epoch-fenced state store, and clears both the persisted `mainMonitor` record and, when the
 * providers module exposes `pause`, the injected pause backend. A successful no-op when no hold exists.
 *
 * @returns {Promise<{status:'locked', holder:object, reason:string} | {status:'ok', cleared:boolean}>}
 */
export async function clearMainPause({
  workRoot, providers = {}, now = Date.now, owner = `rtd-clear-${process.pid}-${randomUUID()}`, lockTtlMs = 5 * 60_000,
}) {
  if (!(typeof lockTtlMs === 'number' && Number.isFinite(lockTtlMs) && lockTtlMs > 0)) throw new TypeError('lockTtlMs must be a positive number');
  if (providers.pause !== undefined && (typeof providers.pause?.get !== 'function' || typeof providers.pause?.put !== 'function')) throw new TypeError('provider pause.get and pause.put are required');
  await mkdir(workRoot, { recursive: true });
  const store = await createStateStore({ workRoot, now });
  const lock = await acquireLock({ lockPath: await store.confinement.resolve('state', 'rtd.lock.d'), repoRoot: workRoot, owner, now, ttlMs: lockTtlMs });
  if (!lock.acquired) return { status: 'locked', holder: lock.holder, reason: lock.reason };
  store.setEpoch(lock.epoch);
  store.setFence({ highWater: () => lock.anchorHighWater() });
  try {
    const previous = (await store.load('rt-main-monitor')).mainMonitor ?? (providers.pause ? await providers.pause.get({ epoch: lock.epoch }) : null);
    // Same order and shape as `writeMonitor(null)`: clear the pause backend first, then the fenced state record.
    if (providers.pause) await providers.pause.put(null, { epoch: lock.epoch });
    await store.update('rt-main-monitor', (s) => { s.mainMonitor = null; });
    return { status: 'ok', cleared: previous !== null && previous !== undefined };
  } finally {
    await lock.release().catch(() => false);
  }
}

/** Wait until `promise` settles (either way) or `ms` passed, whichever comes first; the delay timer is always cleared. Resolves true when it settled. */
async function settleWithin(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise.then(() => true, () => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); })]);
  } finally { clearTimeout(timer); }
}

/** `timeout` resolves after `ms` (never when `ms` is Infinity); `clear()` cancels the timer. Runs `onTimeout` when it fires. */
function withTimeout(ms, onTimeout) {
  let timer;
  const timeout = new Promise((resolve) => {
    if (ms === Infinity) return;
    // Deliberately not unref'd: a never-settling handler or queue provider must still end with the timeout recorded.
    timer = setTimeout(() => { onTimeout(); resolve(); }, Math.min(ms, 2 ** 31 - 1));
  });
  return { timeout, clear: () => clearTimeout(timer) };
}

async function main(argv) {
  if (argv[0] === 'chief') return runChiefCli(argv.slice(1));
  if (argv[0] === 'metrics') {
    console.log(await runMetrics({ argv: argv.slice(1) }));
    return 0;
  }
  if (argv[0] === 'status') {
    const { output, outputPath } = await runStatus({ argv: argv.slice(1) });
    if (outputPath) {
      await writeFile(resolve(outputPath), output, 'utf8');
      return 0;
    }
    console.log(output);
    return 0;
  }
  let args;
  try {
    args = parseArgs({ args: argv, options: { 'work-root': { type: 'string' }, queue: { type: 'string' }, github: { type: 'boolean' }, repo: { type: 'string' }, handler: { type: 'string' }, providers: { type: 'string' }, 'repo-root': { type: 'string' }, workers: { type: 'string' }, 'phase-timeout-ms': { type: 'string' }, 'queue-timeout-ms': { type: 'string' }, 'grace-ms': { type: 'string' }, 'clear-main-pause': { type: 'boolean' }, routing: { type: 'string' }, 'live-decisions': { type: 'string' }, live: { type: 'boolean' }, 'exclusive-with': { type: 'string' }, loop: { type: 'boolean' }, 'poll-ms': { type: 'string' }, 'cycle-deadline-ms': { type: 'string' }, anchor: { type: 'boolean' } } }).values;
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  if (args['clear-main-pause']) {
    // Operator recovery path: no handler and no queue are needed, only the work root and the providers module.
    if (!args['work-root'] || !args.providers) {
      console.error('usage: rtd.mjs --work-root DIR --providers MODULE --clear-main-pause');
      return 2;
    }
    const providers = (await import(pathToFileURL(resolve(args.providers)).href)).default ?? {};
    const result = await clearMainPause({ workRoot: args['work-root'], providers });
    console.log(JSON.stringify(result));
    return exitCodeFor(result);
  }
  if (!args['work-root'] || !args.handler || Boolean(args.queue) === Boolean(args.github) || (args.repo && !args.github) || (args['live-decisions'] && !args.github) || (args.live && !args.github)) {
    console.error('usage: rtd.mjs --work-root DIR (--queue FILE | --github [--repo OWNER/REPO] [--repo-root DIR] [--workers N]) --handler MODULE [--providers MODULE] --routing FILE [--phase-timeout-ms N] [--queue-timeout-ms N] [--grace-ms N] [--live-decisions FILE] [--live] [--exclusive-with PIDFILE] [--loop [--poll-ms N] [--cycle-deadline-ms N]] [--anchor] (MODULE is trusted operator code, not confined to the work root)');
    console.error('       rtd.mjs --work-root DIR --providers MODULE --clear-main-pause');
    return 2;
  }
  // The project pin lives in the repo: --repo-root names it, else the workspace is the parent of `<IN_REPO_DIR>/`. A mismatch refuses to start any work.
  const pin = await checkWorkspacePin(args['repo-root'] ? resolve(args['repo-root']) : resolve(args['work-root'], '..'));
  if (!pin.ok) {
    console.error(pin.message);
    return 3;
  }
  if (args['exclusive-with']) {
    const refusal = await exclusiveRefusal(args['exclusive-with']);
    if (refusal) {
      console.error(`--exclusive-with ${args['exclusive-with']}: ${refusal}; refusing to start`);
      return 2;
    }
  }
  // `--anchor` (passed by roundtable run) marks the work root as an external anchor: an absolute path that is its own workspace.
  if (args.anchor && !isAbsolute(args['work-root'])) {
    console.error('--anchor requires an absolute --work-root path');
    return 2;
  }
  if (args.loop && !loopWorkspace(args['work-root']) && !args.anchor) {
    console.error(`--loop requires --work-root to be a directory named ${IN_REPO_DIR}`);
    return 2;
  }
  // The loop's freeze ledger and heartbeat live under the work root's state dir; the workspace is the parent of `<IN_REPO_DIR>/`.
  const workspace = args.loop ? (loopWorkspace(args['work-root']) ?? resolve(args['work-root'])) : undefined;
  const { stateDir } = daemonStatePaths(args['work-root']);
  const timeouts = {};
  const loop = {};
  for (const [flag, option] of [['phase-timeout-ms', 'phaseTimeoutMs'], ['queue-timeout-ms', 'queueTimeoutMs'], ['grace-ms', 'graceMs'], ['poll-ms', 'pollMs'], ['cycle-deadline-ms', 'cycleDeadlineMs']]) {
    if (args[flag] === undefined) continue;
    const n = Number(args[flag]);
    if (!/^\d+$/.test(args[flag]) || !Number.isSafeInteger(n) || (option !== 'graceMs' && n === 0)) {
      console.error(`--${flag} must be a ${option === 'graceMs' ? 'non-negative' : 'positive'} integer (milliseconds)`);
      return 2;
    }
    if (option === 'pollMs' || option === 'cycleDeadlineMs') loop[option] = n;
    else timeouts[option] = n;
  }
  if (!args.routing) {
    console.error('routing: --routing FILE is required');
    return 2;
  }
  let facts;
  try {
    facts = routingFacts(await loadRouting(args.routing), Date.now());
  } catch (error) {
    if (!(error instanceof RoutingError)) throw error;
    console.error(error.message.replace(/^routing /, 'routing: '));
    return 2;
  }
  const memoryStore = openMemoryStore({ dir: resolve(args['work-root'], 'state') });
  const prompts = {};
  for (const role of ['chief', 'developer', 'fixer', 'reviewer', 'researcher']) {
    const prompt = await readFile(new URL(`../.agents/skills/roundtable-work/prompts/roles/${role}.md`, import.meta.url), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    prompts[role] = appendMemory(renderRolePrompt(prompt, facts), { store: memoryStore, role });
  }
  const routing = { facts, prompts };
  const models = { reviewer: facts.roles.reviewer.model, crossCheck: facts.roles.reviewer.model };
  const handlerModule = await import(pathToFileURL(resolve(args.handler)).href);
  const handler = handlerModule.default;
  const escalationAdapter = handlerModule.escalationAdapter;
  // The trusted handler builds the pre-dispatch preflight (it supplies `exec`); without it no implementer may start.
  const preDispatch = handlerModule.preDispatch;
  if (typeof preDispatch !== 'function') {
    console.error('handler module must export preDispatch (the pre-dispatch preflight)');
    return 2;
  }
  // Reflection runs only when the handler module supplies a provider; otherwise no model is called.
  const memory = handlerModule.reflectionProvider ? { store: memoryStore, provider: handlerModule.reflectionProvider } : undefined;
  const modelRouter = escalationAdapter ? createModelRouter(process.env) : undefined;
  const candidatesFile = join(resolve(args['repo-root'] ?? '.'), CANDIDATES_FILE);
  const candidatesTable = existsSync(candidatesFile) ? JSON.parse(await readFile(candidatesFile, 'utf8')) : undefined;
  const candidates = candidatesTable?.roles;
  const maxEscalationAttempts = escalationAdapter ? escalationAttemptBudget(process.env) : undefined;
  const autoMerge = args.providers ? createProductionAdapter((await import(pathToFileURL(resolve(args.providers)).href)).default) : handlerModule.autoMerge;
  if (args.github && !args.providers) {
    console.error('GitHub workers require --providers MODULE with production gate, GitHub and git providers');
    return 2;
  }
  // GitHub runs are shadow unless --live: then the production GitHub and git providers are used unwrapped.
  const shadow = args.github && !args.live;
  const live = args['live-decisions'] ? JSON.parse(await readFile(resolve(args['live-decisions']), 'utf8')) : {};
  if (shadow) {
    autoMerge.github = createShadowGitHub(autoMerge.github);
    autoMerge.git = createShadowProvider(autoMerge.git, new Set());
  }
  const writer = createGitHubWriter({ repo: args.repo });
  const outbox = args.loop ? openOutbox(workspace, { stateDir }) : undefined;
  const patrolMs = args.loop ? patrolCadenceMs(process.env) : undefined;
  const reader = args.github ? createGitHubReader({ repo: args.repo }) : undefined;
  // Daily self-review (RT-S8b) runs in GitHub loop mode only; the hygiene denylist is pinned by the operator through the environment.
  const goals = args.loop ? await loadGoals() : null;
  const selfReview = args.loop && reader && {
    goals,
    hygiene: { denylistPath: process.env.RT_HYGIENE_DENYLIST, expectedSha256: process.env.RT_HYGIENE_DENYLIST_SHA256, repoRoot: resolve(args['repo-root'] ?? '.') },
    client: createSelfReviewClient({ reader, writer, shadow }),
  };
  const queue = args.github ? createIntakeProvider(reader, { includeRunning: true }) : args.queue;
  // One pass: the existing single runQueue call. `workers` is a number, or a function when looping.
  const pass = async (workers, claimHold) => {
    const result = await runQueue({ workRoot: args['work-root'], queue, handler, preDispatch, commitTime: handlerModule.commitTime, memory, autoMerge, baseSync: !shadow, escalationAdapter, modelRouter, maxEscalationAttempts, observationClients: autoMerge?.observationClients ?? handlerModule.observationClients, models, routing, candidates, fallbackChain: candidatesTable?.fallbackChain?.developer, probe: handlerModule.probe, notify: workspace && ((event) => notifyEvent(workspace, { ...event, stateDir })), claimHold, planGate: await planGateEnabled(), e2eConfig: await loadE2eConfig(), ...timeouts, ...(args.github ? { githubClient: shadow ? createShadowGitHub(writer) : writer, outbox, repoRoot: resolve(args['repo-root'] ?? '.'), workers } : {}) });
    if (args.github) {
      result.triage = queue.triage;
      if (shadow && result.outcomes) await writeShadowCycle({ workRoot: args['work-root'], outcomes: result.outcomes, live });
    }
    return result;
  };
  const baseWorkers = args.workers === undefined ? 2 : Number(args.workers);
  if (args.loop) {
    await mkdir(args['work-root'], { recursive: true });
    const stateStore = await createStateStore({ workRoot: args['work-root'] });
    // An inbox write from this process ends the inter-cycle wait early.
    const wake = createWakeSignal();
    // Off unless <workspace>/<IN_REPO_DIR>/webhook-listener.json enables it; an accepted delivery wakes the loop like any inbox write.
    const webhook = await startConfiguredListener({ root: workspace, inbox: openInbox(workspace, { onWrite: () => wake.notify(), stateDir }) });
    const governor = createResourceGovernor({ root: workspace, stateDir });
    let lastIntakePollAt;
    const code = await runLoop({ pass: async ({ workers, admit, claimHold }) => {
      // Owner replies (/rt confirm|rollback|amend) are applied to the action journal before the line's batch runs.
      const owner = ownerOf(args.repo);
      const inbox = openInbox(workspace, { onWrite: () => wake.notify(), stateDir });
      const journal = openActionJournal(workspace, { git: autoMerge?.git, github: shadow ? createShadowGitHub(writer) : writer, stateDir });
      const ledger = openInterventions(workspace, { stateDir });
      const policy = { autonomy: (await loadAutonomy()).autonomy, journal, ledger };
      const dispatchLine = makeDispatchLine({ root: workspace, owner, policy, stateDir });
      const timers = openTimers(workspace, { stateDir });
      if (selfReview) ensureSelfReviewTimer(timers, selfReview.goals, Date.now());
      ensurePatrolTimer(timers, Date.now(), patrolMs);
      if (selfReview) ensureDigestTimer(timers, goals, Date.now());
      // Off by default: polls configured intake sources at most once per cadence interval (intake-sources.config.json).
      lastIntakePollAt = await intakeCycle({ root: workspace, lastPollAt: lastIntakePollAt, now: Date.now() });
      await cycleSteps({ root: workspace, stateDir, inbox, timers, reader,
        dispatchLine: async (batch) => {
          for (const event of batch.events) if (event.kind === 'owner_comment') {
            recordOwnerEvent({ ledger, event, state: await stateStore.load(String(batch.issue)), owner });
            await applyActionReply({ root: workspace, journal, inbox, owner, event, stateDir });
          }
          for (const event of batch.events) if (selfReview && event.kind === 'heartbeat' && event.payload.job === 'digest') {
            const signals = supervisionSignals({ workspace, stateDir, goals, outbox, now: Date.now() });
            const since = Date.parse(signals.metrics.window.since);
            const merged = ((await reader.listRecentMerges()) ?? []).filter((pr) => Date.parse(pr.mergedAt) >= since);
            const actions = journal.list().filter((a) => a.at >= since);
            const text = buildDigest({ window: signals.metrics.window, metrics: signals.metrics, entries: signals.entries, merged, actions, stage: 'not computed (RT-S12)', thresholds: signals.thresholds, deadLetters: signals.deadLetters });
            await enqueueDigest({ outbox, now: Date.now(), issue: goals.reporting.digestIssue, text, hygiene: selfReview.hygiene });
            notifyEvent(workspace, { event: 'window-reset', key: signals.metrics.window.since, stateDir });
          }
          for (const event of batch.events) if (selfReview && event.kind === 'heartbeat' && event.payload.job && !['digest', 'patrol'].includes(event.payload.job)) {
            await runSelfJob({ root: workspace, now: Date.now(), event, goals: selfReview.goals, inputs: gatherInputs(workspace, stateDir), client: selfReview.client, hygiene: selfReview.hygiene, stateDir });
          }
          for (const event of batch.events) if (event.kind === 'heartbeat' && event.payload.job === 'patrol') await runPatrol({ root: workspace, now: Date.now(), outbox, stateDir });
          await dispatchLine(batch);
        } });
      await sweepAskTimeouts({ root: workspace, policy, stateDir });
      // A closed disk budget (admit false) starts no new queue run; running inbox and outbox work still go on.
      if (admit) console.log(JSON.stringify(await pass(workers, claimHold)));
      // End of each cycle: raise anomaly alerts, then flush the outbox. Notifications also go to the IM channels routed for their subtype in <IN_REPO_DIR>/im-routes.json (none when it is missing); a shadow run sends nothing to IM.
      if (outbox) enqueueAnomalies({ outbox, now: Date.now(), fired: anomalies(supervisionSignals({ workspace, stateDir, goals, outbox, now: Date.now() })) });
      const github = createGitHubOutboxProvider({ writer: shadow ? createShadowGitHub(writer) : writer, digestIssue: goals.reporting.digestIssue });
      await dispatch({ outbox, provider: withWebhook(withIm(github, shadow ? null : loadImRouter({ root: workspace, send: null, stateDir })), shadow ? null : createWebhookSink({ env: process.env })), backoffMs: OUTBOX_BACKOFF_MS, deadAfter: OUTBOX_DEAD_AFTER });
    }, pollMs: loop.pollMs ?? DEFAULT_POLL_MS, cycleDeadlineMs: loop.cycleDeadlineMs ?? 60 * 60_000, workRoot: workspace, stateDir, baseWorkers, wake, prune: governor.prune, budget: governor.budget });
    webhook?.close();
    // A pass that never settled may still hold the process open: end it after stdout is flushed.
    if (code === EXIT_CYCLE_DEADLINE) { process.stdout.write('cycle deadline exceeded\n', () => process.exit(code)); return new Promise(() => {}); }
    return code;
  }
  const result = await pass(baseWorkers);
  const code = exitCodeFor(result);
  if (result.abandonedHandler) {
    // A handler that never settled may still be running and would keep this process alive past the lock's
    // expiry: end the process (after stdout is flushed) so it cannot outlive this run.
    process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(code));
    return new Promise(() => {});
  }
  console.log(JSON.stringify(result));
  return code;
}

const invoked = (() => {
  try { return process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
})();
if (invoked) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
  console.error(err);
  if (err?.abandonedHandler) process.exit(1);
  process.exitCode = 1;
});
