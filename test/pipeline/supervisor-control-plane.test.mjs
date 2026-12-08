import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { addProject, loadState, loadSupervisorSession } from '../../runtime/registry.ts';
import {
  buildSupervisorTurnPrompt,
  parseSupervisorDirectives,
  supervise,
} from '../../runtime/supervisor.ts';

function setupProject(home, slugParts = { owner: 'acme', repo: 'widget' }) {
  const checkout = join(home, 'repos', `${slugParts.owner}__${slugParts.repo}`);
  mkdirSync(checkout, { recursive: true });
  writeFileSync(
    join(checkout, '.roundtable.yml'),
    [
      'checkCommand: ""',
      'lanes: 2',
      'requiredChecks: []',
      'roles:',
      '  implementer:',
      '    harness: agy',
      '    model: gemini-4-hydrogen-medium',
      '  reviewer:',
      '    harness: agy',
      '    model: gemini-4-hydrogen-medium',
      '  fixer:',
      '    harness: agy',
      '    model: gemini-4-hydrogen-medium',
      '  splitter:',
      '    harness: agy',
      '    model: gemini-4-hydrogen-medium',
      '',
    ].join('\n'),
  );
  return checkout;
}

function createFakeForge(initialIssues = []) {
  const issues = new Map(initialIssues.map((issue) => [issue.number, { ...issue, labels: [...issue.labels] }]));
  const comments = [];
  const pulls = new Map();
  let nextPr = 100;

  return {
    issues,
    comments,
    pulls,
    async listIssues() {
      return [...issues.values()];
    },
    async addLabels(issue, labels) {
      const row = issues.get(issue);
      if (!row) return;
      row.labels = [...new Set([...row.labels, ...labels])];
    },
    async removeLabels(issue, labels) {
      const row = issues.get(issue);
      if (!row) return;
      row.labels = row.labels.filter((l) => !labels.includes(l));
    },
    async comment(issue, body) {
      comments.push({ issue, body });
    },
    async listComments(issue) {
      return comments.filter((c) => c.issue === issue).map((c) => ({ body: c.body, createdAt: '2026-12-08T12:00:00Z' }));
    },
    async findPull(branch) {
      return pulls.get(branch) ?? null;
    },
    async openPull(input) {
      const number = nextPr;
      nextPr += 1;
      pulls.set(input.branch, { number, branch: input.branch, headSha: 'abc123', merged: false, body: input.body });
      return { number };
    },
    async checks() {
      return [];
    },
    async failedLog() {
      return '';
    },
    async merge(pr) {
      for (const pull of pulls.values()) {
        if (pull.number === pr) pull.merged = true;
      }
    },
    async defaultBranch() {
      return 'main';
    },
    async defaultHead() {
      return 'main-sha';
    },
    async createIssue() {
      return { number: 999 };
    },
    async diff() {
      return 'diff --git a/a.ts b/a.ts\n+console.log(1);\n';
    },
  };
}

function createFakeGit(checkout) {
  let headSha = 'init-sha';
  let aheadFlag = false;
  return {
    async ensureWorktree(issue) {
      return join(checkout, '.wt', String(issue));
    },
    async head() {
      return headSha;
    },
    async ahead() {
      return aheadFlag;
    },
    async changedFiles() {
      return [];
    },
    async commitAll() {
      headSha = 'commit-sha-1';
      aheadFlag = true;
      return headSha;
    },
    async diff() {
      return 'diff --git a/a.ts b/a.ts\n+export const ok = true;\n';
    },
    async pushLane() {},
    async updateFromDefault() {
      return { status: 'clean', head: headSha };
    },
  };
}

function createHarnessSpawn(handlers) {
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write() {}, end() {} };
    child.kill = () => {};

    queueMicrotask(() => {
      const argText = args.join(' ');
      const reply = handlers(argText, calls.length);
      child.stdout.emit('data', Buffer.from(JSON.stringify({ response: JSON.stringify(reply) })));
      child.emit('close', 0);
    });
    return child;
  };
  return { spawn, calls };
}

test('parseSupervisorDirectives parses raw JSON, fenced JSON, and bare arrays', () => {
  const direct = parseSupervisorDirectives('{"directives":[{"action":"claim","issue":12}],"reply":"claimed"}');
  assert.deepEqual(direct, { directives: [{ action: 'claim', project: undefined, issue: 12, lane: undefined }], reply: 'claimed' });

  const fenced = parseSupervisorDirectives('Here is the plan:\n```json\n{"directives":[{"action":"pause","reason":"quota"}]}\n```');
  assert.deepEqual(fenced, { directives: [{ action: 'pause', project: undefined, reason: 'quota', until: undefined }], reply: undefined });

  const arr = parseSupervisorDirectives('[{"action":"reply","issue":5,"message":"on it"}]');
  assert.deepEqual(arr, { directives: [{ action: 'reply', project: undefined, issue: 5, inboxId: undefined, message: 'on it' }] });
});

test('supervisor control plane feeds lane state, registry status, and inbox asks/blocks and executes claim + advance', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-cp-claim-adv-'));
  try {
    const checkout = setupProject(home);
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout });
    const forge = createFakeForge([
      { number: 42, title: 'Fix widget', body: 'Files: runtime/a.ts', labels: ['rt:go'], state: 'open' },
    ]);
    const git = createFakeGit(checkout);

    const inbox = openInbox(home);
    inbox.append({ id: 'ask-1', kind: 'ask', body: { issue: 42, question: 'Proceed?' } });
    inbox.append({ id: 'blk-1', kind: 'block', body: { issue: 10, reason: 'ci flaked' } });

    const seenPrompts = [];
    const supervisorAdapter = {
      name: 'agy',
      supportsJsonSchema: false,
      async run() {
        throw new Error('unexpected single-shot run');
      },
      async runSession(req) {
        seenPrompts.push(req);
        return {
          ok: true,
          sessionId: 'sup-sess-1',
          text: JSON.stringify({
            directives: [
              { action: 'claim', project: project.slug, issue: 42, lane: '1' },
              { action: 'advance', project: project.slug, lane: '1' },
            ],
            reply: 'claimed #42 and started lane 1',
          }),
          retryable: false,
          timedOut: false,
          tokens: { input: 10, output: 5, thinking: 0, cacheRead: 0, total: 15 },
        };
      },
    };

    const { spawn, calls } = createHarnessSpawn((argText) => {
      if (argText.includes('Role: implementer')) {
        return { runId: 'impl-1', status: 'ok', verdict: null, head: 'commit-sha-1', artifacts: [], evidence: [], usage: null };
      }
      return { runId: 'rev-1', status: 'ok', verdict: 'pass', head: 'commit-sha-1', artifacts: [], evidence: [], usage: null };
    });

    const code = await supervise({
      home,
      once: true,
      now: () => 1_700_000_000_000,
      spawn,
      supervisorAdapter,
      projectServices: () => ({ forge, git }),
    });

    assert.equal(code, 0);
    assert.equal(seenPrompts.length, 1);
    assert.equal(seenPrompts[0].role, 'supervisor');
    assert.match(seenPrompts[0].prompt, /## Registry Status/);
    assert.match(seenPrompts[0].prompt, /acme\/widget/);
    assert.match(seenPrompts[0].prompt, /## Lane State/);
    assert.match(seenPrompts[0].prompt, /## Pending Inbox Asks & Blocks/);
    assert.match(seenPrompts[0].prompt, /ask-1/);
    assert.match(seenPrompts[0].prompt, /blk-1/);

    // Implementer + reviewer harness workers were spawned under supervisor direction.
    assert.equal(calls.length, 2);
    assert.equal(forge.pulls.get('rt/42')?.merged, true);
    assert.equal(openInbox(home).applied('ask-1'), true);
    assert.equal(openInbox(home).applied('blk-1'), true);

    const session = await loadSupervisorSession(home);
    assert.equal(session?.sessionId, 'sup-sess-1');
    assert.equal(session?.turnCount, 1);
    assert.equal(session?.status, 'idle');

    // Second wake resumes the persistent supervisor session.
    const secondCode = await supervise({
      home,
      once: true,
      now: () => 1_700_000_300_000,
      spawn,
      supervisorAdapter,
      projectServices: () => ({ forge, git }),
    });
    assert.equal(secondCode, 0);
    assert.equal(seenPrompts[1].resume, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervisor control plane executes unblock, pause, and reply directives', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-cp-directives-'));
  try {
    const checkout = setupProject(home);
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout });
    const forge = createFakeForge([
      { number: 77, title: 'Blocked issue', body: 'Details', labels: ['rt:blocked', 'rt:ask'], state: 'open' },
    ]);
    const git = createFakeGit(checkout);

    const supervisorAdapter = {
      name: 'agy',
      supportsJsonSchema: false,
      async run() {
        throw new Error('unexpected run');
      },
      async runSession() {
        return {
          ok: true,
          sessionId: 'sup-sess-2',
          text: JSON.stringify({
            directives: [
              { action: 'unblock', project: project.slug, issue: 77, reason: 'resolved in session' },
              { action: 'reply', project: project.slug, issue: 77, inboxId: 'ask-77', message: 'Unblocked and ready.' },
              { action: 'pause', project: project.slug, reason: 'awaiting deploy window', until: '2026-12-09T00:00:00Z' },
            ],
          }),
          retryable: false,
          timedOut: false,
          tokens: { input: 5, output: 5, thinking: 0, cacheRead: 0, total: 10 },
        };
      },
    };

    const code = await supervise({
      home,
      once: true,
      now: () => 1_700_000_000_000,
      supervisorAdapter,
      projectServices: () => ({ forge, git }),
    });

    assert.equal(code, 0);
    const issue77 = forge.issues.get(77);
    assert.deepEqual(issue77?.labels, ['rt:go']);
    assert.equal(forge.comments.length, 2);
    assert.match(forge.comments[0].body, /unblocked: resolved in session/);
    assert.equal(forge.comments[1].body, 'Unblocked and ready.');

    const state = await loadState(home, project.slug);
    assert.equal(state.pauseReason, 'awaiting deploy window');
    assert.equal(state.pauseUntil, '2026-12-09T00:00:00Z');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('failed supervisor turn leaves inbox asks pending for retry', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-cp-retry-'));
  try {
    const checkout = setupProject(home);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout });
    const inbox = openInbox(home);
    inbox.append({ id: 'ask-retry', kind: 'ask', body: { issue: 9, question: 'Retry?' } });

    const prompt = await buildSupervisorTurnPrompt(home, inbox.rows());
    assert.match(prompt, /ask-retry/);

    const supervisorAdapter = {
      name: 'agy',
      supportsJsonSchema: false,
      async run() {
        throw new Error('unexpected run');
      },
      async runSession() {
        return {
          ok: false,
          sessionId: 'sup-err',
          text: '',
          retryable: true,
          timedOut: false,
          tokens: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
          error: 'model unavailable',
        };
      },
    };

    const errors = [];
    const code = await supervise({
      home,
      once: true,
      supervisorAdapter,
      onError: (err) => { errors.push(err instanceof Error ? err.message : String(err)); },
    });

    assert.equal(code, 1);
    assert.deepEqual(errors, ['model unavailable']);
    assert.equal(openInbox(home).applied('ask-retry'), false);
    const logText = readFileSync(join(home, '.roundtable', 'logs', 'supervisor.log'), 'utf8');
    assert.match(logText, /model unavailable/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
