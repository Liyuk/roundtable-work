// Host bridge (host-side glue, so it may run gh; runtime/ stays free of subprocesses): rt-work.sh and rt-sched.py send their comments, label add/remove and notifications through the durable outbox.
// Each call enqueues one item (before its gh call), then delivers only that item with the real gh.
// A failed item is recorded and dead-lettered, never retried, so a stale write cannot land after a later one. Exit 0 only when this call's item was delivered.
//   node host/outbox-bridge.mjs <root> <repo> comment <issue> <bodyFile|->   (body from stdin when "-")
//   node host/outbox-bridge.mjs <root> <repo> label <issue> add|rm <label>
//   node host/outbox-bridge.mjs <root> <repo> merge <issue|""> <pr> <head> <highRisk 0|1>     (tier-gated squash; then the done-pending-confirmation notice)
//   node host/outbox-bridge.mjs <root> <repo> rollback <issue|""> <pr> <head> <mergeSha>   (runs bin/rt-revert)
//   node host/outbox-bridge.mjs <root> <repo> stall-cycle   (snapshot JSON on stdin; stall-alert notices through submit, #668)
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHubOutboxProvider } from '../runtime/lib/outbox-github.mjs';
import { openOutbox } from '../runtime/lib/outbox.mjs';
import { mergeItem, mergedNotice, requestRollback, rollbackItem } from '../runtime/lib/merge-outbox.mjs';
import { hostMergeRefusal } from '../runtime/lib/merge-tier.mjs';
import { runLoopStallCycle } from '../runtime/lib/loop-stall-cycle.mjs';
import { notifyEvent } from '../runtime/lib/watch-rules.mjs';
import { loadImRouter, withIm } from '../runtime/lib/outbox-im.mjs';
import { createWebhookSink } from '../runtime/lib/outbox-webhook.mjs';
import { fetchTransport } from '../scripts/im-transport.mjs';

// Comment ids derive from the body, so a replayed identical comment is refused by enqueue. Accepted trade-off: identical text on the same issue is posted once.
export const commentItem = (issue, body) => ({ id: `comment:${issue}:${createHash('sha256').update(body).digest('hex').slice(0, 16)}`, kind: 'comment', issue, payload: { body } });

// Label ids are unique per write, so an add, remove, add cycle is three distinct writes.
export function labelItem(issue, op, label) {
  if (op !== 'add' && op !== 'rm') throw new TypeError(`label op must be add or rm: ${op}`);
  return { id: `label:${issue}:${op}:${label}:${randomUUID()}`, kind: 'label', issue, payload: { op, label } };
}

// The gh writer runs the real CLI with an argument array (no shell). gh's stderr is passed through on failure.
export function ghWriter({ gh, repo, rtHome }) {
  const run = (file, args, input, env) => {
    const r = spawnSync(file, args, { encoding: 'utf8', input, env });
    if (r.status !== 0) {
      process.stderr.write(r.stderr);
      throw new Error(r.stderr.trim().slice(0, 200));
    }
    return r.stdout;
  };
  const ghRun = (args, input) => run(gh, args, input);
  return {
    // Returns the commit that landed on main (undefined when gh reports none).
    squashMerge: (pr, head, issue) => {
      ghRun(['pr', 'merge', String(pr), '-R', repo, '--squash', '--match-head-commit', head, '--body', issue ? `Closes #${issue}` : '']);
      return JSON.parse(ghRun(['pr', 'view', String(pr), '-R', repo, '--json', 'mergeCommit'])).mergeCommit?.oid;
    },
    // Reverts through the existing mechanism (bin/rt-revert reads state/merges.log under RT_HOME).
    revertMerge: (mergeSha) => run(join(dirname(fileURLToPath(import.meta.url)), 'bin', 'rt-revert'), [mergeSha], undefined, { ...process.env, RT_HOME: rtHome }),
    addLabel: (issue, label) => ghRun(['issue', 'edit', String(issue), '-R', repo, '--add-label', label]),
    removeLabel: (issue, label) => ghRun(['issue', 'edit', String(issue), '-R', repo, '--remove-label', label]),
    pullRequest: async (pr) => {
      const live = JSON.parse(ghRun(['pr', 'view', String(pr), '-R', repo, '--json', 'files,labels']));
      return { files: live.files.map((file) => file.path), labels: live.labels.map((label) => label.name) };
    },
    listComments: async (issue) => JSON.parse(ghRun(['issue', 'view', String(issue), '-R', repo, '--json', 'comments'])).comments,
    createComment: (issue, body) => ghRun(['issue', 'comment', String(issue), '-R', repo, '--body-file', '-'], body),
  };
}

export function hostProvider(writer, im) {
  const notify = withIm(createGitHubOutboxProvider({ writer }), im);
  return {
    deliver(item) {
      if (item.kind === 'merge') {
        const { op, pr, head, mergeSha } = item.payload;
        if (op === 'squash') return { ok: true, mergeSha: writer.squashMerge(pr, head, item.issue) };
        writer.revertMerge(mergeSha);
        return { ok: true };
      }
      if (item.kind === 'label' && item.payload.op === 'rm') {
        writer.removeLabel(item.issue, item.payload.label);
        return { ok: true };
      }
      // A notification without an issue (a red-main stall-alert) has no GitHub target on the host: the webhook sink carries it.
      if (item.kind === 'notification' && item.issue == null) return { ok: true, github: 'skipped: no issue' };
      return notify.deliver(item);
    },
  };
}

// Enqueue one item, then deliver it unless it already has a receipt or was dead-lettered. Returns whether it has a receipt.
// After the provider delivers a notification, the webhook sink posts it too; a webhook failure is logged and keeps the receipt.
export async function submit({ root, writer, item, send, env = process.env }) {
  const outbox = openOutbox(root);
  outbox.enqueue(item);
  if (outbox.pending().every((i) => i.id !== item.id)) return outbox.receipts().has(item.id);
  let receipt;
  try {
    receipt = await hostProvider(writer, loadImRouter({ root, send: send ?? fetchTransport, env })).deliver({ ...item });
  } catch (error) {
    outbox.recordFailure(item.id, error.message, Date.now());
    outbox.markDead(item.id);
    return false;
  }
  outbox.markDelivered(item.id, receipt);
  const sink = createWebhookSink({ env, send });
  if (sink && item.kind === 'notification') await sink.deliver(item).catch((error) => process.stderr.write(`webhook notification not delivered: ${error.message}\n`));
  return true;
}

// Self-judgment (#668): loop-stall observes the scheduler's snapshot; each stall-alert firing is delivered through submit (same ledger key).
export async function stallCycle({ root, writer, snapshot, send, env = process.env }) {
  const { firings } = runLoopStallCycle({ root, snapshot, config: {} });
  for (const f of firings) await submit({ root, writer, item: { ...f.item, payload: { ...f.item.payload, of: `${f.kind} ${f.root == null ? 'main' : `#${f.root}`} (${f.class})` } }, send, env });
  return firings.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, repo, op, issue, a, b, c] = process.argv.slice(2);
  const writer = ghWriter({ gh: process.env.RT_GH_REAL || '/usr/bin/gh', repo, rtHome: root });
  if (op === 'stall-cycle') {
    await stallCycle({ root, writer, snapshot: JSON.parse(readFileSync(0, 'utf8')) });
  } else if (op === 'merge' || op === 'rollback') {
    const cause = { issue: Number(issue) || null, pr: Number(a), head: b, mergeSha: c };
    if (op === 'merge') {
      const refusal = await hostMergeRefusal({ readLive: () => writer.pullRequest(cause.pr), evidence: { highRisk: c === '1' }, revertOf: b.startsWith('rt/revert-') ? b : undefined });
      if (refusal) {
        process.stderr.write(`REFUSE[tier]: ${refusal}\n`);
        process.exitCode = 2;
      } else {
        const merge = mergeItem(cause);
        const delivered = await submit({ root, writer, item: merge });
        // The notice names the commit the squash receipt reports; with no landed sha known, no notice is sent.
        const mergeSha = openOutbox(root).receipts().get(merge.id)?.mergeSha;
        if (delivered && cause.issue && mergeSha) await submit({ root, writer, item: mergedNotice({ ...cause, mergeSha }) });
        if (delivered) notifyEvent(root, { event: 'pr-merged', issue: cause.issue, key: cause.pr });
        if (delivered && cause.issue) notifyEvent(root, { event: 'issue-merged', issue: cause.issue, key: cause.issue });
        process.exitCode = delivered ? 0 : 1;
      }
    } else {
      // requestRollback enqueues once; submit then delivers that same pending item.
      const requested = requestRollback(root, cause).ok;
      process.exitCode = requested && (await submit({ root, writer, item: rollbackItem(cause) })) ? 0 : 1;
    }
  } else {
    const item = op === 'comment' ? commentItem(Number(issue), readFileSync(a === '-' ? 0 : a, 'utf8')) : labelItem(Number(issue), a, b);
    process.exitCode = (await submit({ root, writer, item })) ? 0 : 1;
  }
}
