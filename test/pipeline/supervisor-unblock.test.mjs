import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { postAsk, settleAsks } from '../../runtime/ask.ts';
import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';
import { splitOpenRequirements } from '../../runtime/split.ts';
import {
  createInMemorySupervisorSession,
  openSupervisorSession,
  unblockInSession,
} from '../../runtime/supervisor-session.ts';

function makeHarnessSpawn(modeRef = { reject: false }) {
  return function spawn(command, _args, options = {}) {
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on() {} },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (command !== 'fake-harness') {
        handle.onOut?.(Buffer.from(''));
        handle.onClose?.(0, null);
        return;
      }
      const env = options.env ?? {};
      const role = env.ROUNDTABLE_ROLE ?? '';
      const mode = env.ROUNDTABLE_MODE ?? 'write';
      const result = {
        runId: `${role}-1`,
        status: 'ok',
        verdict: mode === 'plan' ? (modeRef.reject ? 'reject' : 'pass') : null,
        head: null,
        artifacts: [],
        evidence: [],
        usage: { input: 2, output: 2, parseOk: true },
      };
      handle.onOut?.(Buffer.from(JSON.stringify(result)));
      handle.onClose?.(0, null);
    });
    return handle;
  };
}

function makeTestProject(root, { ciRedRef }) {
  const config = defaultProjectConfig();
  config.checkCommand = 'node -e "process.exit(0)"';
  config.lanes = 1;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }

  const issues = new Map([
    [13, {
      number: 13,
      title: 'Fix flaky worker',
      body: 'Files: runtime/a.ts\nFix the worker.',
      labels: ['rt:go'],
      state: 'open',
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
  ]);
  const pulls = new Map();
  const comments = [];
  const heads = new Map();
  const counts = new Map();
  const ahead = new Set();

  const forge = {
    async listIssues() { return [...issues.values()]; },
    async addLabels(number, labels) {
      const issue = issues.get(number);
      for (const label of labels) if (!issue.labels.includes(label)) issue.labels.push(label);
    },
    async removeLabels(number, labels) {
      const issue = issues.get(number);
      issue.labels = issue.labels.filter((label) => !labels.includes(label));
    },
    async comment(number, body) {
      comments.push({ number, body, createdAt: '2026-01-02T00:00:00.000Z' });
    },
    async listComments(number) {
      return comments.filter((row) => row.number === number);
    },
    async findPull(branch) { return pulls.get(branch) ?? null; },
    async openPull(input) {
      const number = 100 + Number(input.branch.split('/')[1]);
      pulls.set(input.branch, {
        number,
        branch: input.branch,
        headSha: heads.get(Number(input.branch.split('/')[1])) ?? 'missing',
        merged: false,
        body: input.body,
      });
      return { number };
    },
    async checks(sha) {
      return [{
        name: 'ci',
        status: 'completed',
        conclusion: ciRedRef.red ? 'failure' : 'success',
        runId: `run-${sha}`,
      }];
    },
    async failedLog() { return 'assertion failed'; },
    async merge(pr) {
      const pull = [...pulls.values()].find((row) => row.number === pr);
      pull.merged = true;
      const issue = Number(pull.branch.split('/')[1]);
      issues.get(issue).state = 'closed';
    },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected create'); },
    async diff() { return 'diff --git a/runtime/a.ts b/runtime/a.ts\n+ok\n'; },
  };

  const git = {
    async ensureWorktree(issue) { return join(root, String(issue)); },
    async head(worktree) { return heads.get(Number(worktree.split('/').pop())) ?? 'sha-base'; },
    async ahead(worktree) { return ahead.has(Number(worktree.split('/').pop())); },
    async changedFiles(worktree) {
      return ahead.has(Number(worktree.split('/').pop())) ? ['runtime/a.ts'] : [];
    },
    async commitAll(worktree) {
      const issue = Number(worktree.split('/').pop());
      const n = (counts.get(issue) ?? 0) + 1;
      counts.set(issue, n);
      const sha = `h-${issue}-${n}`;
      heads.set(issue, sha);
      ahead.add(issue);
      return sha;
    },
    async diff() { return 'diff --git a/runtime/a.ts b/runtime/a.ts\n+ok\n'; },
    async pushLane(branch) {
      const issue = Number(branch.split('/')[1]);
      const pull = pulls.get(branch);
      if (pull) pull.headSha = heads.get(issue);
    },
    async updateFromDefault(worktree) {
      return { status: 'clean', head: await git.head(worktree) };
    },
  };

  return { config, issues, pulls, comments, forge, git };
}

test('lane block surfaces to persistent supervisor inbox and resumes on in-session owner reply', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-unblock-'));
  try {
    const ciRedRef = { red: true };
    const { config, issues, pulls, comments, forge, git } = makeTestProject(root, { ciRedRef });
    const state = emptyState(1);

    await runLaneCycle({
      config,
      forge,
      git,
      spawn: makeHarnessSpawn(),
      state,
      save: async () => {},
      home: root,
      slug: 'acme__widget',
    });

    assert.equal(issues.get(13).labels.includes('rt:blocked'), true);
    assert.equal(issues.get(13).labels.includes('rt:go'), false);

    // Re-open from disk to verify persistence across sessions.
    const reopened = openSupervisorSession(root);
    const pending = reopened.pending('acme__widget');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].kind, 'block');
    assert.equal(pending[0].issue, 13);
    assert.equal(pending[0].laneId, '1');
    assert.match(pending[0].reason, /CI stayed red/);

    // Owner replies in-session without manually editing GitHub labels.
    const { entry, applied } = await unblockInSession({
      session: reopened,
      target: { issue: 13, slug: 'acme__widget' },
      reply: 'CI flake fixed; retry the lane',
      by: 'owner',
    });
    assert.equal(entry?.status, 'resolved');
    assert.equal(entry?.resolution?.action, 'resume');
    assert.equal(applied, false);

    // CI turns green; next cycle clears rt:blocked, restores rt:go, claims, and merges.
    ciRedRef.red = false;
    await runLaneCycle({
      config,
      forge,
      git,
      spawn: makeHarnessSpawn(),
      state,
      save: async () => {},
      home: root,
      slug: 'acme__widget',
    });

    assert.equal(issues.get(13).labels.includes('rt:blocked'), false);
    assert.equal(issues.get(13).labels.includes('rt:go'), true);
    assert.equal(pulls.get('rt/13').merged, true);
    assert.equal(openSupervisorSession(root).pending('acme__widget').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lane block works with mirrorLabels: false and resumes via owner-proxy in-session reply', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-unblock-nomirror-'));
  try {
    const ciRedRef = { red: true };
    const { config, issues, pulls, comments, forge, git } = makeTestProject(root, { ciRedRef });
    const state = emptyState(1);
    const session = createInMemorySupervisorSession();

    await runLaneCycle({
      config,
      forge,
      git,
      spawn: makeHarnessSpawn(),
      state,
      save: async () => {},
      slug: 'acme__widget',
      session,
      mirrorLabels: false,
    });

    // GitHub labels and comments were not stamped with rt:blocked, yet the block is in the inbox.
    assert.equal(issues.get(13).labels.includes('rt:blocked'), false);
    assert.equal(issues.get(13).labels.includes('rt:wip'), false);
    assert.equal(comments.length, 0);
    assert.equal(session.hasPending(13, 'acme__widget'), true);

    // Running another cycle while pending in inbox must NOT re-claim #13.
    await runLaneCycle({
      config,
      forge,
      git,
      spawn: makeHarnessSpawn(),
      state,
      save: async () => {},
      slug: 'acme__widget',
      session,
      mirrorLabels: false,
    });
    assert.equal(state.lanes[0].issue, null);
    assert.equal(session.pending('acme__widget').length, 1);

    // Owner-proxy unblocks in-session and CI is now green.
    ciRedRef.red = false;
    const res = await unblockInSession({
      session,
      target: { issue: 13, slug: 'acme__widget' },
      reply: 'Proxy approved retry',
      by: 'owner-proxy',
      forge,
      slug: 'acme__widget',
      mirrorLabels: false,
    });
    assert.equal(res.applied, true);
    assert.equal(res.entry?.resolution?.by, 'owner-proxy');

    await runLaneCycle({
      config,
      forge,
      git,
      spawn: makeHarnessSpawn(),
      state,
      save: async () => {},
      slug: 'acme__widget',
      session,
      mirrorLabels: false,
    });
    assert.equal(pulls.get('rt/13').merged, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ask surfaces to supervisor inbox and settles via in-session reply without GitHub comment', async () => {
  const issue = {
    number: 30,
    title: 'Split requirement',
    body: 'Parent requirement',
    labels: ['rt:requirement', 'rt:go'],
    state: 'open',
  };
  const created = [];
  const comments = [];
  const forge = {
    async listIssues() { return [issue, ...created]; },
    async comment(number, body) { comments.push({ number, body, createdAt: '2026-01-01T00:00:00.000Z' }); },
    async listComments(number) { return comments.filter((row) => row.number === number); },
    async addLabels(number, labels) {
      const target = number === 30 ? issue : created.find((row) => row.number === number);
      for (const label of labels) if (!target.labels.includes(label)) target.labels.push(label);
    },
    async removeLabels(number, labels) {
      const target = number === 30 ? issue : created.find((row) => row.number === number);
      target.labels = target.labels.filter((label) => !labels.includes(label));
    },
    async createIssue(input) {
      const child = { number: 31, title: input.title, body: input.body, labels: [...input.labels], state: 'open' };
      created.push(child);
      return { number: 31 };
    },
  };

  let step = 0;
  const harness = {
    name: 'command',
    supportsJsonSchema: false,
    async run() {
      step += 1;
      const payload = step === 1
        ? { children: [], ask: { question: 'Use SQLite or JSONL?', options: ['jsonl', 'block'], default: 'block', timeout: '1h' } }
        : { children: [{ title: 'Implement JSONL store', body: 'Use JSONL.', files: ['runtime/a.ts'] }], ask: null };
      return {
        result: {
          runId: `split-${step}`,
          status: 'ok',
          verdict: null,
          head: null,
          artifacts: [],
          evidence: [JSON.stringify(payload)],
          usage: { input: 1, output: 1, parseOk: true },
        },
        retryable: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };

  const config = defaultProjectConfig();
  config.roles.splitter = { harness: 'command', model: 'fake', command: 'fake' };
  const session = createInMemorySupervisorSession();

  // First split posts an ask (with rt:ask mirrored + inbox enqueued).
  const filed1 = await splitOpenRequirements({
    config,
    forge,
    harness,
    worktree: tmpdir(),
    session,
    slug: 'acme__widget',
  });
  assert.equal(filed1, 0);
  assert.equal(issue.labels.includes('rt:ask'), true);
  assert.equal(session.pending('acme__widget').length, 1);
  assert.equal(session.pending('acme__widget')[0].kind, 'ask');

  // Owner-proxy answers in-session; settleAsks clears rt:ask without any GitHub reply comment.
  session.reply({ issue: 30, slug: 'acme__widget' }, { reply: 'jsonl', by: 'owner-proxy' });
  const settled = await settleAsks(forge, Date.parse('2026-01-01T00:05:00.000Z'), {
    session,
    slug: 'acme__widget',
  });
  assert.equal(settled, 1);
  assert.equal(issue.labels.includes('rt:ask'), false);
  assert.equal(session.pending('acme__widget').length, 0);

  // Next split picks up the requirement and files the child issue.
  const filed2 = await splitOpenRequirements({
    config,
    forge,
    harness,
    worktree: tmpdir(),
    session,
    slug: 'acme__widget',
  });
  assert.equal(filed2, 1);
  assert.equal(created.length, 1);
});

test('postAsk with mirrorLabels: false skips GitHub labels and still supports timeout in session', async () => {
  const issue = {
    number: 40,
    title: 'Silent ask',
    body: 'Check',
    labels: ['rt:go'],
    state: 'open',
  };
  const comments = [];
  const forge = {
    async listIssues() { return [issue]; },
    async comment(number, body) { comments.push({ number, body }); },
    async listComments() { return comments; },
    async addLabels(_number, labels) {
      for (const label of labels) if (!issue.labels.includes(label)) issue.labels.push(label);
    },
    async removeLabels(_number, labels) {
      issue.labels = issue.labels.filter((label) => !labels.includes(label));
    },
  };
  const session = createInMemorySupervisorSession({ now: () => Date.parse('2026-01-01T00:00:00.000Z') });

  await postAsk(
    forge,
    40,
    { question: 'Proceed?', options: ['yes', 'block'], defaultOption: 'block', timeout: '1h' },
    { session, slug: 'acme__widget', mirrorLabels: false, now: () => Date.parse('2026-01-01T00:00:00.000Z') },
  );

  assert.equal(issue.labels.includes('rt:ask'), false);
  assert.equal(comments.length, 0);
  assert.equal(session.hasPending(40, 'acme__widget'), true);

  const settled = await settleAsks(forge, Date.parse('2026-01-01T02:00:00.000Z'), {
    session,
    slug: 'acme__widget',
    mirrorLabels: false,
  });
  assert.equal(settled, 1);
  assert.equal(session.hasPending(40, 'acme__widget'), false);
  assert.equal(session.list({ issue: 40 })[0].resolution?.action, 'block');
  assert.equal(issue.labels.includes('rt:blocked'), false);
});

test('openSupervisorSession preserves monotonic sequence IDs across reload without collisions', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-seq-'));
  try {
    const first = openSupervisorSession(root);
    const e1 = first.enqueue({ kind: 'block', issue: 1, slug: 'acme__widget', reason: 'r1' });
    const e2 = first.enqueue({ kind: 'block', issue: 2, slug: 'acme__widget', reason: 'r2' });
    assert.equal(e1.id, 'block:acme__widget:1:1');
    assert.equal(e2.id, 'block:acme__widget:2:2');

    first.reply(e2.id, { reply: 'go', by: 'owner' });

    const reloaded = openSupervisorSession(root);
    const e3 = reloaded.enqueue({ kind: 'block', issue: 2, slug: 'acme__widget', reason: 'r3' });
    assert.equal(e3.id, 'block:acme__widget:2:3');
    assert.equal(reloaded.list().length, 3);
    assert.equal(reloaded.get(e2.id)?.status, 'resolved');
    assert.equal(reloaded.get(e3.id)?.status, 'pending');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
