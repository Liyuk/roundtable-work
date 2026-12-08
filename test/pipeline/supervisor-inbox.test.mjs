import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  enqueueLaneAsk,
  enqueueLaneBlock,
  hasUnresolvedIntervention,
  postAsk,
  settleAsks,
} from '../../runtime/ask.ts';
import { createHarness } from '../../runtime/harness.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';
import {
  createSupervisorSessionRunner,
  formatInboxInterventions,
  parseInSessionResolutions,
} from '../../runtime/supervisor-session.ts';

function fakeForge(initialIssues = []) {
  const issues = new Map(initialIssues.map((issue) => [issue.number, { ...issue, labels: [...issue.labels] }]));
  const comments = [];
  const pulls = new Map();
  let nextPr = 1;

  return {
    issues,
    comments,
    pulls,
    async listIssues() {
      return [...issues.values()].map((issue) => ({ ...issue, labels: [...issue.labels] }));
    },
    async addLabels(issue, labels) {
      const row = issues.get(issue);
      if (!row) return;
      for (const label of labels) {
        if (!row.labels.includes(label)) row.labels.push(label);
      }
    },
    async removeLabels(issue, labels) {
      const row = issues.get(issue);
      if (!row) return;
      row.labels = row.labels.filter((label) => !labels.includes(label));
    },
    async comment(issue, body) {
      comments.push({ number: issue, body, createdAt: '2026-12-08T00:00:00.000Z' });
    },
    async listComments(issue) {
      return comments.filter((c) => c.number === issue).map((c) => ({ body: c.body, createdAt: c.createdAt }));
    },
    async findPull(branch) {
      return pulls.get(branch) ?? null;
    },
    async openPull({ branch, title, body }) {
      const number = nextPr++;
      pulls.set(branch, { number, branch, headSha: `sha-${number}`, merged: false, body, title });
      return { number };
    },
    async checks() {
      return [{ name: 'ci', status: 'completed', conclusion: 'success' }];
    },
    async failedLog() {
      return '';
    },
    async merge(prNumber) {
      for (const pr of pulls.values()) {
        if (pr.number === prNumber) pr.merged = true;
      }
    },
    async defaultBranch() {
      return 'main';
    },
    async defaultHead() {
      return 'head-main';
    },
    async createIssue() {
      return { number: 999 };
    },
    async diff() {
      return 'diff --git a/a.ts b/a.ts\n';
    },
  };
}

function fakeGit(root) {
  const heads = new Map();
  const aheadSet = new Set();
  return {
    aheadSet,
    async ensureWorktree(issue) {
      return join(root, `wt-${issue}`);
    },
    async head(worktree) {
      return heads.get(worktree) ?? 'sha-init';
    },
    async ahead(worktree) {
      return aheadSet.has(worktree);
    },
    async changedFiles() {
      return [];
    },
    async commitAll(worktree) {
      const sha = `sha-${Date.now()}`;
      heads.set(worktree, sha);
      aheadSet.add(worktree);
      return sha;
    },
    async diff() {
      return 'diff --git a/a.ts b/a.ts\n+ok\n';
    },
    async pushLane() {},
    async updateFromDefault(worktree) {
      return { status: 'clean', head: heads.get(worktree) ?? 'sha-init' };
    },
  };
}

function fakeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    const call = { command, args, options };
    calls.push(call);
    const answer = script(call, calls.length);
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (answer.stderr) handle.onErr?.(Buffer.from(answer.stderr));
      if (answer.stdout) handle.onOut?.(Buffer.from(answer.stdout));
      handle.onClose?.(answer.code ?? 0, null);
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

test('inbox persists structured lane_ask and lane_block items, deduplicates unresolved, and tracks resolve/resume', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-struct-'));
  try {
    const inbox = openInbox(home);
    const askId = enqueueLaneAsk(inbox, {
      issue: 42,
      laneId: '1',
      title: 'Migrate DB',
      question: 'Drop legacy table?',
      options: ['yes', 'no'],
      defaultOption: 'no',
      timeout: '1h',
      mirrorGitHub: false,
    });
    assert.ok(askId);
    // Duplicate unresolved ask for same issue is ignored.
    assert.equal(
      enqueueLaneAsk(inbox, {
        issue: 42,
        question: 'Duplicate?',
        options: ['a'],
        defaultOption: 'a',
        timeout: '1h',
      }),
      null,
    );

    const blockId = enqueueLaneBlock(inbox, {
      issue: 43,
      laneId: '2',
      title: 'Fix build',
      stage: 'implement',
      reason: 'implementer failed after retry budget',
      mirrorGitHub: false,
    });
    assert.ok(blockId);
    assert.equal(hasUnresolvedIntervention(inbox, 42), true);
    assert.equal(hasUnresolvedIntervention(inbox, 43), true);
    assert.equal(inbox.unresolved().length, 2);

    assert.equal(inbox.resolve(askId, { action: 'answer', reply: 'yes', resolvedBy: 'owner' }), true);
    // Re-resolving is a no-op.
    assert.equal(inbox.resolve(askId, { action: 'answer', reply: 'no' }), false);

    // Reopen from disk to verify persistence.
    const reopened = openInbox(home);
    assert.equal(reopened.unresolved().length, 1);
    assert.equal(reopened.unresolved()[0].id, blockId);
    assert.equal(reopened.resolved(askId)?.reply, 'yes');
    assert.equal(reopened.pendingResumes().length, 1);
    assert.equal(reopened.pendingResumes()[0].row.id, askId);

    reopened.markResumed(askId);
    assert.equal(openInbox(home).pendingResumes().length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('postAsk and settleAsks route through inbox with optional GitHub mirror', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-ask-inbox-'));
  try {
    const forge = fakeForge([
      { number: 51, title: 'Ask without GitHub mirror', body: '', labels: ['rt:go'], state: 'open' },
      { number: 52, title: 'Ask with GitHub mirror', body: '', labels: ['rt:go'], state: 'open' },
    ]);
    const inbox = openInbox(home);
    const t0 = Date.parse('2026-12-08T10:00:00.000Z');

    const id1 = await postAsk(
      forge,
      51,
      { question: 'Use fast path?', options: ['yes', 'block'], defaultOption: 'yes', timeout: '1h' },
      { inbox, now: () => t0, mirrorGitHub: false, title: 'Ask without GitHub mirror' },
    );
    assert.ok(id1);
    assert.equal(forge.issues.get(51).labels.includes('rt:ask'), false);
    assert.equal(forge.comments.filter((c) => c.number === 51).length, 0);

    const id2 = await postAsk(
      forge,
      52,
      { question: 'Deploy now?', options: ['deploy', 'block'], defaultOption: 'block', timeout: '1h' },
      { inbox, now: () => t0, mirrorGitHub: true, title: 'Ask with GitHub mirror' },
    );
    assert.ok(id2);
    assert.equal(forge.issues.get(52).labels.includes('rt:ask'), true);
    assert.equal(forge.comments.filter((c) => c.number === 52).length, 1);

    // Advance past 1h timeout and settle.
    const settled = await settleAsks(forge, t0 + 2 * 60 * 60 * 1000, { inbox });
    assert.equal(settled, 2);
    assert.equal(inbox.resolved(id1)?.action, 'timeout_default');
    assert.equal(inbox.resolved(id1)?.reply, 'yes');
    assert.equal(inbox.resolved(id2)?.action, 'block');
    assert.equal(forge.issues.get(52).labels.includes('rt:blocked'), true);
    assert.equal(forge.issues.get(52).labels.includes('rt:ask'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('lane block enqueues into supervisor inbox without requiring rt:blocked on GitHub, and in-session reply resumes lane', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-lane-sup-inbox-'));
  try {
    const config = defaultProjectConfig('acme__widget');
    config.lanes = 1;
    config.maxFixRounds = 1;
    config.checkCommand = 'true';
    config.roles.implementer = { harness: 'command', model: 'm1', command: 'fake-impl' };
    config.roles.reviewer = { harness: 'command', model: 'm1', command: 'fake-rev' };
    config.roles.fixer = { harness: 'command', model: 'm1', command: 'fake-fix' };

    const forge = fakeForge([
      { number: 77, title: 'Flaky lane task', body: 'Fix it', labels: ['rt:go'], state: 'open' },
    ]);
    const git = fakeGit(home);
    const state = emptyState(config.lanes);
    const inbox = openInbox(home);

    let implAttempt = 0;
    const laneSpawn = fakeSpawn((call) => {
      if (call.command === 'sh') return { code: 0, stdout: '' };
      const role = call.options?.env?.ROUNDTABLE_ROLE;
      if (role === 'implementer') {
        implAttempt += 1;
        if (implAttempt === 1) {
          return {
            code: 1,
            stdout: JSON.stringify({ runId: 'imp-1', status: 'error', verdict: null, head: null, artifacts: [], evidence: ['boom'], usage: null }),
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ runId: 'imp-2', status: 'ok', verdict: 'pass', head: 'sha-2', artifacts: [], evidence: ['done'], usage: null }),
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ runId: 'rev-1', status: 'ok', verdict: 'pass', head: 'sha-2', artifacts: [], evidence: ['lgtm'], usage: null }),
      };
    });

    // Cycle 1: implementer fails -> lane blocks into inbox, without stamping rt:blocked on GitHub.
    await runLaneCycle({
      config,
      forge,
      git,
      spawn: laneSpawn,
      state,
      home,
      inbox,
      mirrorGitHubLabels: false,
      save: async () => {},
    });

    const unresolved = inbox.unresolved('lane_block');
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].body.issue, 77);
    assert.equal(forge.issues.get(77).labels.includes('rt:blocked'), false);
    assert.equal(forge.issues.get(77).labels.includes('rt:wip'), false);

    // Cycle 2 before resolution: lane does NOT re-claim #77 because inbox item is unresolved.
    await runLaneCycle({
      config,
      forge,
      git,
      spawn: laneSpawn,
      state,
      home,
      inbox,
      mirrorGitHubLabels: false,
      save: async () => {},
    });
    assert.equal(implAttempt, 1);
    assert.equal(state.lanes[0].issue, null);

    // Supervisor session surfaces the blocked item to the operator (owner-proxy), who replies in-session to resolve it.
    const supPrompts = [];
    const supSpawn = fakeSpawn((call) => {
      supPrompts.push(call.options.env.ROUNDTABLE_PROMPT);
      return {
        code: 0,
        stdout: `Acknowledged.\nResolve ${unresolved[0].id}: resume`,
      };
    });
    const supAdapter = createHarness({
      role: { harness: 'command', model: 'sup-model', command: 'fake-sup' },
      spawn: supSpawn,
    });
    const runner = createSupervisorSessionRunner({
      home,
      adapter: supAdapter,
      worktree: home,
      model: 'sup-model',
      inbox,
    });

    assert.equal(runner.pendingInterventions().length, 1);
    const surfaced = await runner.surfacePending();
    assert.ok(surfaced);
    assert.match(supPrompts[0], /BLOCKED #77/);
    assert.match(supPrompts[0], /implementer failed after the retry budget/);
    assert.deepEqual(surfaced.resolvedIds, [unresolved[0].id]);
    assert.equal(inbox.unresolved().length, 0);
    assert.equal(inbox.resolved(unresolved[0].id)?.action, 'resume');
    assert.equal(inbox.resolved(unresolved[0].id)?.resolvedBy, 'owner-proxy');

    // Cycle 3: lane resumes #77, implements, reviews, and merges!
    await runLaneCycle({
      config,
      forge,
      git,
      spawn: laneSpawn,
      state,
      home,
      inbox,
      mirrorGitHubLabels: false,
      save: async () => {},
    });
    assert.equal(implAttempt, 2);
    assert.equal(forge.pulls.get('rt/77')?.merged, true);
    assert.equal(inbox.resumed(unresolved[0].id), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervisor session replyToItem and parseInSessionResolutions resolve asks and unblock GitHub mirror', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-reply-'));
  try {
    const forge = fakeForge([
      { number: 88, title: 'Blocked mirrored issue', body: '', labels: ['rt:blocked'], state: 'open' },
    ]);
    const inbox = openInbox(home);
    const blockId = enqueueLaneBlock(inbox, {
      issue: 88,
      title: 'Blocked mirrored issue',
      reason: 'CI stayed red',
      mirrorGitHub: true,
    });
    assert.ok(blockId);

    const parsed = parseInSessionResolutions(`Resolve ${blockId}: unblock\n<!-- rt:resolve {"id":"other:1","action":"answer","reply":"ok"} -->`);
    assert.deepEqual(parsed, [
      { id: blockId, action: 'unblock', reply: 'unblock' },
      { id: 'other:1', action: 'answer', reply: 'ok' },
    ]);
    assert.match(formatInboxInterventions(inbox.unresolved()), /BLOCKED #88/);

    const supAdapter = createHarness({
      role: { harness: 'command', model: 'sup-model', command: 'fake-sup' },
      spawn: fakeSpawn(() => ({ code: 0, stdout: 'ok' })),
    });
    const runner = createSupervisorSessionRunner({
      home,
      adapter: supAdapter,
      worktree: home,
      model: 'sup-model',
      inbox,
    });

    const replyResult = await runner.replyToItem(blockId, {
      action: 'unblock',
      reply: 'retrying after flake fix',
      resolvedBy: 'owner',
      forge,
    });
    assert.equal(replyResult.resolved, true);
    assert.equal(forge.issues.get(88).labels.includes('rt:blocked'), false);
    assert.equal(forge.issues.get(88).labels.includes('rt:go'), true);
    assert.equal(inbox.resumed(blockId), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
