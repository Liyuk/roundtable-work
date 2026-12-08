import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { main } from '../../runtime/cli.ts';
import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, saveState } from '../../runtime/registry.ts';
import { supervise } from '../../runtime/supervisor.ts';
import { openSupervisorInbox } from '../../runtime/supervisor-inbox.ts';
import { parseSupervisorDirectives, runSupervisorChat } from '../../runtime/supervisor-control.ts';

function tokens() {
  return { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 };
}

function binding(decide) {
  const calls = [];
  const adapter = {
    name: 'fake',
    supportsJsonSchema: false,
    async run() {
      throw new Error('lane harness should not run inside the supervisor session');
    },
    async runSession(request) {
      calls.push(request);
      return {
        ok: true,
        sessionId: request.sessionId,
        text: decide(request, calls.length),
        retryable: false,
        timedOut: false,
        tokens: tokens(),
      };
    },
  };
  return { calls, binding: { adapter, model: 'fake-model', worktree: tmpdir() } };
}

function fence(actions) {
  return `Noted.\n\`\`\`roundtable-directives\n${JSON.stringify({ actions })}\n\`\`\`\n`;
}

function quietSpawn() {
  return {
    stdout: { on() {} },
    stderr: { on() {} },
    on(event, fn) {
      if (event === 'close') queueMicrotask(() => fn(0));
    },
    kill() {},
  };
}

test('directives parse from the last fence and ignore surrounding prose', () => {
  const text = [
    'Here is the example the prompt showed:',
    '```roundtable-directives',
    '{"actions":[{"type":"hold"}]}',
    '```',
    'The owner-proxy answered.',
    '```roundtable-directives',
    '{"actions":[{"type":"unblock","issue":"12","reply":"proceed","by":"owner-proxy"},{"type":"bogus"}]}',
    '```',
  ].join('\n');
  assert.deepEqual(parseSupervisorDirectives(text), [
    { type: 'unblock', issue: 12, reply: 'proceed', by: 'owner-proxy' },
  ]);
  assert.deepEqual(parseSupervisorDirectives('no fence here'), []);
});

test('supervise holds unless the session emits advance', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-decide-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    let mode = 'hold';
    const harness = binding(() => (mode === 'advance'
      ? fence([{ type: 'advance' }])
      : fence([{ type: 'hold', reason: 'waiting on the owner' }])));
    const advanced = [];
    const held = await supervise({
      home,
      once: true,
      now: () => 1_700_000_000_000,
      supervisorBinding: harness.binding,
      advanceProject: async (project) => {
        advanced.push(project.slug);
        return { restart: false };
      },
    });
    assert.equal(held, 0);
    assert.deepEqual(advanced, []);
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0].resume, false);
    assert.match(harness.calls[0].prompt, /Mode: wake/);
    assert.match(harness.calls[0].prompt, /tick:1700000000000/);
    assert.match(harness.calls[0].prompt, /You are the persistent supervisor/);

    mode = 'advance';
    const ran = await supervise({
      home,
      once: true,
      now: () => 1_700_000_300_000,
      supervisorBinding: harness.binding,
      advanceProject: async (project) => {
        advanced.push(project.slug);
        return { restart: false };
      },
    });
    assert.equal(ran, 0);
    assert.deepEqual(advanced, ['acme__widget']);
    assert.equal(harness.calls[1].resume, true);
    assert.equal(harness.calls[1].sessionId, harness.calls[0].sessionId);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a missing supervisor harness does not fall back to the lane scheduler', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-nobind-'));
  try {
    let advanced = 0;
    const code = await supervise({
      home,
      once: true,
      advanceProject: async () => {
        advanced += 1;
        return { restart: false };
      },
    });
    assert.equal(code, 1);
    assert.equal(advanced, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('lane block is surfaced to the session and an owner-proxy reply resumes it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-unblock-'));
  const checkout = mkdtempSync(join(tmpdir(), 'rt-sup-co-'));
  try {
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout });
    const state = emptyState(1);
    state.lanes[0].issue = 12;
    state.lanes[0].title = 'Need a decision';
    state.lanes[0].stage = 'implement';
    await saveState(home, project.slug, state);

    const issue = {
      number: 12,
      title: 'Need a decision',
      body: 'Choose a default.',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const comments = [];
    const forge = {
      async listIssues() { return [issue]; },
      async addLabels(_number, labels) {
        for (const label of labels) if (!issue.labels.includes(label)) issue.labels.push(label);
      },
      async removeLabels(_number, labels) {
        issue.labels = issue.labels.filter((label) => !labels.includes(label));
      },
      async comment(_number, body) { comments.push(body); },
      async listComments() { return []; },
      async findPull() { return null; },
      async defaultBranch() { return 'main'; },
      async checks() { return []; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 1 }; },
      async createIssue() { return { number: 99 }; },
    };
    const git = {
      async ensureWorktree() { return checkout; },
      async ahead() { return false; },
      async head() { return 'abc'; },
      async changedFiles() { return []; },
      async commitAll() { return 'abc'; },
      async diff() { return ''; },
      async pushLane() {},
      async updateFromDefault() { return { status: 'clean', head: 'abc' }; },
    };
    const config = defaultProjectConfig();
    config.checkCommand = 'true';
    config.maxFixRounds = 1;
    config.roles.implementer = { harness: 'command', model: 'm', command: 'fake-cli' };
    config.roles.splitter = { harness: 'command', model: 'm', command: 'fake-cli' };

    await runLaneCycle({
      config,
      forge,
      git,
      spawn: quietSpawn,
      state,
      save: async () => {},
      home,
      slug: project.slug,
    });

    assert.equal(issue.labels.includes('rt:blocked'), true);
    assert.equal(issue.labels.includes('rt:go'), false);
    const pending = openSupervisorInbox(home).pending(project.slug);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].kind, 'block');
    assert.equal(pending[0].issue, 12);
    assert.match(pending[0].reason, /implementer failed/);

    const harness = binding((request) => {
      const owner = request.prompt.split('Owner message:').at(-1) ?? '';
      if (owner.includes('Unblock #12')) {
        return [
          'Resuming #12. The owner-proxy said to take the default.',
          '```roundtable-directives',
          JSON.stringify({
            actions: [{ type: 'unblock', issue: 12, reply: 'proceed with the default', by: 'owner-proxy' }],
          }),
          '```',
        ].join('\n');
      }
      return fence([{ type: 'hold' }]);
    });

    const opened = await runSupervisorChat({ home, deps: { binding: harness.binding, openForge: async () => forge } });
    assert.equal(opened.resumed, false);
    assert.equal(opened.turnCount, 0);
    assert.match(opened.pending.map((entry) => entry.reason).join('\n'), /implementer failed/);

    const replied = await runSupervisorChat({
      home,
      message: 'Unblock #12 and continue. I am the owner-proxy.',
      deps: { binding: harness.binding, openForge: async () => forge },
    });
    assert.equal(replied.resumed, true);
    assert.equal(replied.sessionId, opened.sessionId);
    assert.equal(replied.turnCount, 1);
    assert.equal(harness.calls[0].resume, false);
    assert.match(harness.calls[0].prompt, /Unblock #12/);
    assert.match(harness.calls[0].prompt, /implementer failed/);
    assert.equal(issue.labels.includes('rt:blocked'), false);
    assert.equal(issue.labels.includes('rt:go'), true);
    assert.match(comments.at(-1), /Resolved: owner-proxy/);
    assert.match(comments.at(-1), /proceed with the default/);
    assert.equal(openSupervisorInbox(home).pending().length, 0);

    const chunks = [];
    const stderr = [];
    const code = await main(['chat', 'What is waiting on me?'], {
      home,
      cwd: home,
      env: process.env,
      stdout: { write: (chunk) => { chunks.push(String(chunk)); } },
      stderr: { write: (chunk) => { stderr.push(String(chunk)); } },
      supervisorBinding: harness.binding,
      openForge: async () => forge,
    });
    assert.equal(code, 0, stderr.join(''));
    const printed = chunks.join('');
    assert.match(printed, /roundtable-directives/);
    assert.match(printed, /"type":"hold"/);
    const stored = await (await import('../../runtime/registry.ts')).loadSupervisorSession(home);
    assert.equal(stored?.sessionId, opened.sessionId);
    assert.equal(stored?.turnCount, 2);

    const statusChunks = [];
    const statusCode = await main(['status'], {
      home,
      cwd: home,
      env: process.env,
      stdout: { write: (chunk) => { statusChunks.push(String(chunk)); } },
      stderr: { write() {} },
    });
    assert.equal(statusCode, 0);
    const status = statusChunks.join('');
    assert.match(status, /acme\/widget/);
    assert.match(status, /lane 1/);
    assert.doesNotMatch(status, /session /);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});
