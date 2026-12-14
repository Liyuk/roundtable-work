import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addProject,
  addSupervisor,
  bindProjectSupervisor,
  saveState,
  emptyState,
  supervisorConfigPath,
} from '../runtime/registry.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';
import {
  collectSupervisorSnapshot,
  deliverSupervisorWake,
  executeSupervisorActions,
  laneStagesPath,
  loadSupervisorBinding,
  parseSupervisorDirectives,
  readLaneStages,
  readSupervisorMemory,
  readTranscript,
  runSupervisorChat,
  supervisorMemoryPath,
} from '../runtime/supervisor-control.ts';
import { runLaneCycle, runProjectCycle } from '../runtime/lanes.ts';
import { ingestInboundMessage, startInboundWebhookServer } from '../runtime/inbox-ingest.ts';

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-routing-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function mockForge(initialIssues = []) {
  const issues = initialIssues.map((row) => ({ ...row, labels: [...(row.labels ?? [])] }));
  const comments = [];
  const created = [];
  const closed = [];
  let nextNum = 100;

  const forge = {
    async listIssues() {
      return issues.map((row) => ({ ...row, labels: [...row.labels] }));
    },
    async createIssue({ title, body, labels }) {
      const num = nextNum++;
      const row = { number: num, title, body, state: 'open', labels: [...labels] };
      issues.push(row);
      created.push(row);
      return { number: num };
    },
    async addLabels(num, labels) {
      const hit = issues.find((r) => r.number === num);
      if (hit) {
        for (const l of labels) {
          if (!hit.labels.includes(l)) hit.labels.push(l);
        }
      }
    },
    async removeLabels(num, labels) {
      const hit = issues.find((r) => r.number === num);
      if (hit) hit.labels = hit.labels.filter((l) => !labels.includes(l));
    },
    async comment(num, body) {
      comments.push({ number: num, body });
    },
    async listComments(num) {
      return comments.filter((c) => c.number === num).map((c) => ({ body: c.body }));
    },
    async closeIssue(num) {
      const hit = issues.find((r) => r.number === num);
      if (hit) hit.state = 'closed';
      closed.push(num);
    },
    async findPull() {
      return null;
    },
    async defaultBranch() {
      return 'main';
    },
    async checks() {
      return [];
    },
    async failedLog() {
      return '';
    },
    async merge() {},
    async openPull() {
      return { number: 1 };
    },
  };

  return { forge, issues, comments, created, closed };
}

function mockGit(worktree) {
  return {
    async ensureWorktree() { return worktree; },
    async ahead() { return false; },
    async head() { return 'abc1234'; },
    async changedFiles() { return []; },
    async commitAll() { return 'abc1234'; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'abc1234' }; },
  };
}

function mockSpawn(code = 0, stderr = '') {
  return () => ({
    stdout: { on() {} },
    stderr: {
      on(event, fn) {
        if (event === 'data' && stderr) queueMicrotask(() => fn(Buffer.from(stderr)));
      },
    },
    on(event, fn) {
      if (event === 'close') queueMicrotask(() => fn(code));
    },
    kill() {},
  });
}

function mockBinding(worktree, replyText) {
  const prompts = [];
  const binding = {
    model: 'mock-model',
    worktree,
    adapter: {
      name: 'mock',
      async run() { return { ok: true, text: '' }; },
      async runSession(opts) {
        prompts.push(opts.prompt);
        return {
          ok: true,
          text: typeof replyText === 'function' ? replyText(opts.prompt) : replyText,
          sessionId: opts.sessionId,
          usage: { input: 10, output: 10, thinking: 0, cacheRead: 0, total: 20 },
        };
      },
    },
  };
  return { binding, prompts };
}

test('M=1 defaults project for directives; M>=2 refuses missing project and rejects cross-supervisor targets', async (t) => {
  const home = makeHome(t);
  await addSupervisor(home, 'alpha');
  await addSupervisor(home, 'beta');

  const pAlpha1 = await addProject(home, {
    slug: 'acme__alpha1',
    owner: 'acme',
    repo: 'alpha1',
    checkout: join(home, 'repos', 'alpha1'),
  });
  await bindProjectSupervisor(home, pAlpha1.slug, 'alpha');

  const pBeta = await addProject(home, {
    slug: 'acme__beta',
    owner: 'acme',
    repo: 'beta',
    checkout: join(home, 'repos', 'beta'),
  });
  await bindProjectSupervisor(home, pBeta.slug, 'beta');

  const alpha1Forge = mockForge([
    { number: 10, title: 'Feature A', body: 'Files: a.ts', state: 'open', labels: [] },
    { number: 11, title: 'Old issue', body: 'Files: b.ts', state: 'open', labels: [] },
    { number: 12, title: 'Parent issue', body: 'Files: c.ts', state: 'open', labels: [] },
  ]);
  const betaForge = mockForge([
    { number: 99, title: 'Beta secret', body: 'Files: secret.ts', state: 'open', labels: [] },
  ]);
  const forges = new Map([
    [pAlpha1.slug, alpha1Forge.forge],
    [pBeta.slug, betaForge.forge],
  ]);
  const openForge = async (p) => forges.get(p.slug);

  // M=1 for alpha: omitting `project` defaults to acme__alpha1
  const notes1 = [];
  const res1 = await executeSupervisorActions(
    [
      { type: 'promote', issue: 10 },
      { type: 'create', title: 'New task', body: 'Do work', files: ['x.ts'] },
      { type: 'close', issue: 11, reason: 'superseded' },
    ],
    { home, supervisor: 'alpha', openForge, onNote: (line) => notes1.push(line) },
  );
  assert.equal(res1.skippedActions, undefined);
  assert.ok(alpha1Forge.issues.find((i) => i.number === 10).labels.includes('ss:go'));
  assert.equal(alpha1Forge.created.length, 1);
  assert.deepEqual(alpha1Forge.closed, [11]);

  // Cross-supervisor target: alpha trying to target beta's project is refused
  const crossNotes = [];
  const crossRes = await executeSupervisorActions(
    [
      { type: 'promote', issue: 99, project: 'acme__beta' },
      { type: 'create', project: 'acme__beta', title: 'Intrusion', body: 'Nope', files: ['z.ts'] },
      { type: 'unblock', issue: 99, project: 'acme__beta', reply: 'go', by: 'owner' },
    ],
    { home, supervisor: 'alpha', openForge, onNote: (line) => crossNotes.push(line) },
  );
  assert.equal(crossNotes.length, 3);
  assert.match(crossNotes[0], /not owned by supervisor "alpha"/);
  assert.equal(crossRes.skippedPromotes?.length, 1);
  assert.equal(crossRes.skippedActions?.length, 3);
  assert.equal(betaForge.issues.find((i) => i.number === 99).labels.includes('rt:go'), false);
  assert.equal(betaForge.created.length, 0);

  // Add second project to alpha -> M=2
  const pAlpha2 = await addProject(home, {
    slug: 'acme__alpha2',
    owner: 'acme',
    repo: 'alpha2',
    checkout: join(home, 'repos', 'alpha2'),
  });
  await bindProjectSupervisor(home, pAlpha2.slug, 'alpha');
  const alpha2Forge = mockForge([
    { number: 20, title: 'Feature B', body: 'Files: d.ts', state: 'open', labels: [] },
  ]);
  forges.set(pAlpha2.slug, alpha2Forge.forge);

  // M=2 without `project`: all project-scoped directives are refused with onNote + skip record
  const m2Notes = [];
  const m2Res = await executeSupervisorActions(
    [
      { type: 'promote', issue: 20 },
      { type: 'create', title: 'Ambiguous', body: 'Missing project', files: ['m.ts'] },
      { type: 'split', issue: 12, children: [{ title: 'Sub', body: 'Part', files: ['s.ts'] }] },
      { type: 'close', issue: 20, reason: 'nope' },
      { type: 'unblock', issue: 20, reply: 'go', by: 'owner' },
      { type: 'block', issue: 20, reply: 'stop', by: 'owner' },
    ],
    { home, supervisor: 'alpha', openForge, onNote: (line) => m2Notes.push(line) },
  );
  assert.equal(m2Notes.length, 6);
  for (const note of m2Notes) {
    assert.match(note, /owns 2 projects; specify "project"/);
  }
  assert.equal(m2Res.skippedPromotes?.length, 1);
  assert.equal(m2Res.skippedCloses?.length, 1);
  assert.equal(m2Res.skippedActions?.length, 6);
  assert.equal(alpha2Forge.issues.find((i) => i.number === 20).labels.includes('rt:go'), false);

  // M=2 WITH explicit `project` (parsed from directive JSON) succeeds and targets the right repo
  const parsed = parseSupervisorDirectives(
    '```roundtable-directives\n'
    + '{"actions":[{"type":"promote","issue":20,"project":"acme__alpha2"}]}\n'
    + '```',
  );
  const okRes = await executeSupervisorActions(parsed, {
    home,
    supervisor: 'alpha',
    openForge,
    onNote: (line) => m2Notes.push(line),
  });
  assert.equal(okRes.skippedActions, undefined);
  assert.ok(alpha2Forge.issues.find((i) => i.number === 20).labels.includes('ss:go'));
});

test('per-supervisor memory.md, transcript.jsonl, and lane-stages.json are isolated and do not collide', async (t) => {
  const home = makeHome(t);
  await addSupervisor(home, 'alpha');
  await addSupervisor(home, 'beta');

  const pDefault = await addProject(home, {
    slug: 'acme__def',
    owner: 'acme',
    repo: 'def',
    checkout: join(home, 'repos', 'def'),
  });
  const pAlpha = await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: join(home, 'repos', 'alpha'),
  });
  await bindProjectSupervisor(home, pAlpha.slug, 'alpha');

  const t0 = 1_700_000_000_000;
  const sDef = emptyState(1);
  sDef.lanes[0] = { ...sDef.lanes[0], issue: 1, stage: 'implement', startedAt: new Date(t0).toISOString() };
  await saveState(home, pDefault.slug, sDef);

  const sAlpha = emptyState(1);
  sAlpha.lanes[0] = { ...sAlpha.lanes[0], issue: 2, stage: 'review', startedAt: new Date(t0).toISOString() };
  await saveState(home, pAlpha.slug, sAlpha);

  const defForge = mockForge([{ number: 1, title: 'Def issue', body: '', state: 'open', labels: ['rt:go', 'rt:wip'] }]);
  const alphaForge = mockForge([{ number: 2, title: 'Alpha issue', body: '', state: 'open', labels: ['rt:go', 'rt:wip'] }]);
  const openForge = async (p) => (p.slug === pDefault.slug ? defForge.forge : alphaForge.forge);

  const snapDef = await collectSupervisorSnapshot(home, { openForge, now: () => t0 + 1000 });
  const snapAlpha = await collectSupervisorSnapshot(home, { supervisor: 'alpha', openForge, now: () => t0 + 1000 });

  assert.deepEqual(snapDef.activeLanes.map((l) => l.issue), [1]);
  assert.deepEqual(snapAlpha.activeLanes.map((l) => l.issue), [2]);

  const stagesDef = await readLaneStages(home);
  const stagesAlpha = await readLaneStages(home, 'alpha');
  assert.ok(stagesDef['acme__def:1']);
  assert.equal(stagesDef['acme__alpha:1'], undefined);
  assert.ok(stagesAlpha['acme__alpha:1']);
  assert.equal(stagesAlpha['acme__def:1'], undefined);
  assert.notEqual(laneStagesPath(home), laneStagesPath(home, 'alpha'));

  // Run chats & wakes for default and alpha
  const defChat = mockBinding(pDefault.checkout, '```roundtable-directives\n{"actions":[{"type":"remember","note":"default note"}]}\n```');
  const alphaChat = mockBinding(pAlpha.checkout, '```roundtable-directives\n{"actions":[{"type":"remember","note":"alpha note"}]}\n```');

  await runSupervisorChat({
    home,
    message: 'hello default',
    deps: { binding: defChat.binding, openForge },
  });
  await runSupervisorChat({
    home,
    supervisor: 'alpha',
    message: 'hello alpha',
    deps: { binding: alphaChat.binding, openForge },
  });

  assert.match(await readSupervisorMemory(home), /default note/);
  assert.doesNotMatch(await readSupervisorMemory(home), /alpha note/);
  assert.match(await readSupervisorMemory(home, 'alpha'), /alpha note/);
  assert.doesNotMatch(await readSupervisorMemory(home, 'alpha'), /default note/);
  assert.notEqual(supervisorMemoryPath(home), supervisorMemoryPath(home, 'alpha'));

  const defTranscript = await readTranscript(home);
  const alphaTranscript = await readTranscript(home, 'alpha');
  assert.ok(defTranscript.some((l) => l.text.includes('hello default')));
  assert.ok(!defTranscript.some((l) => l.text.includes('hello alpha')));
  assert.ok(alphaTranscript.some((l) => l.text.includes('hello alpha')));
  assert.ok(!alphaTranscript.some((l) => l.text.includes('hello default')));

  // Wake for beta has no memory from default or alpha
  const betaWake = mockBinding(home, '```roundtable-directives\n{"actions":[{"type":"hold"}]}\n```');
  await deliverSupervisorWake({
    home,
    supervisor: 'beta',
    events: [],
    status: 'idle',
    deps: { binding: betaWake.binding, openForge },
  });
  assert.doesNotMatch(betaWake.prompts[0], /default note/);
  assert.doesNotMatch(betaWake.prompts[0], /alpha note/);
});

test('loadSupervisorBinding merges partial overrides over base supervisor.json and defaults worktree to owned project', async (t) => {
  const home = makeHome(t);
  await addSupervisor(home, 'alpha');
  const alphaCheckout = join(home, 'repos', 'alpha');
  const pAlpha = await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: alphaCheckout,
  });
  await bindProjectSupervisor(home, pAlpha.slug, 'alpha');

  mkdirSync(join(home, '.solosteward'), { recursive: true });
  writeFileSync(
    supervisorConfigPath(home),
    JSON.stringify({
      harness: 'command',
      model: 'base-model',
      command: 'echo ok',
      worktree: join(home, 'repos', 'default'),
    }),
  );

  mkdirSync(join(home, '.solosteward', 'supervisors', 'alpha'), { recursive: true });
  writeFileSync(
    supervisorConfigPath(home, 'alpha'),
    JSON.stringify({
      model: 'alpha-override-model',
      effort: 'high',
    }),
  );

  const spawn = async () => ({ code: 0, stdout: '', stderr: '' });
  const alphaBinding = await loadSupervisorBinding(home, { supervisor: 'alpha', spawn });
  assert.equal(alphaBinding.model, 'alpha-override-model');
  assert.equal(alphaBinding.effort, 'high');
  assert.equal(alphaBinding.worktree, alphaCheckout);

  const defaultBinding = await loadSupervisorBinding(home, { spawn });
  assert.equal(defaultBinding.model, 'base-model');
  assert.equal(defaultBinding.worktree, join(home, 'repos', 'default'));
});

test('runLaneCycle and runProjectCycle route blocks to the owning supervisor inbox when deps.inbox is omitted', async (t) => {
  const home = makeHome(t);
  await addSupervisor(home, 'alpha');
  const checkout = join(home, 'repos', 'alpha');
  mkdirSync(checkout, { recursive: true });
  const pAlpha = await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout,
  });
  await bindProjectSupervisor(home, pAlpha.slug, 'alpha');

  const state = emptyState(1);
  // Claimed issue with failedRounds >= 1? Let's test via a blocked PR or adoptOrphans/check failure:
  // Simplest: runLaneCycle with an open rt:go issue that has a branch/PR or block via checkCommand failing on implementer:
  // Actually, if a lane is in 'implement' and implementer fails with fatal error, block() enqueues into inbox!
  state.lanes[0] = {
    ...state.lanes[0],
    issue: 7,
    title: 'Stuck issue',
    stage: 'implement',
    startedAt: new Date(1_700_000_000_000).toISOString(),
  };

  const { forge } = mockForge([
    { number: 7, title: 'Stuck issue', body: '', state: 'open', labels: ['rt:go', 'rt:wip'] },
  ]);
  const config = defaultProjectConfig();
  config.checkCommand = 'npm test';
  config.maxFixRounds = 1;
  config.roles.implementer = { harness: 'command', model: 'm', command: 'false' };

  await runLaneCycle({
    home,
    slug: pAlpha.slug,
    config,
    state,
    forge,
    git: mockGit(checkout),
    spawn: mockSpawn(1, 'fatal error'),
    save: async () => {},
  });

  const alphaPending = openSupervisorInbox(home, { supervisor: 'alpha' }).pending();
  const defaultPending = openSupervisorInbox(home).pending();
  assert.equal(alphaPending.length, 1);
  assert.equal(alphaPending[0].issue, 7);
  assert.equal(alphaPending[0].slug, pAlpha.slug);
  assert.equal(defaultPending.length, 0);

  // Also verify runProjectCycle uses the owning supervisor inbox (resumes the resolved notice)
  openSupervisorInbox(home, { supervisor: 'alpha' }).reply(alphaPending[0].id, {
    reply: 'retry now',
    by: 'owner',
    action: 'resume',
  });
  await runProjectCycle({
    home,
    slug: pAlpha.slug,
    checkout,
    config: { ...config, checkCommand: '' },
    state: emptyState(1),
    forge: mockForge([{ number: 7, title: 'Stuck issue', body: '', state: 'open', labels: ['rt:blocked'] }]).forge,
    git: mockGit(checkout),
    spawn: mockSpawn(0),
    save: async () => {},
  });
  const afterAlpha = openSupervisorInbox(home, { supervisor: 'alpha' }).list({ unappliedOnly: true });
  assert.equal(afterAlpha.length, 0);
});

test('ingestInboundMessage and webhook server route by supervisor, ?supervisor=, and slug fallback', async (t) => {
  const home = makeHome(t);
  await addSupervisor(home, 'alpha');
  await addSupervisor(home, 'beta');
  const pAlpha = await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: join(home, 'repos', 'alpha'),
  });
  await bindProjectSupervisor(home, pAlpha.slug, 'alpha');

  // 1) Explicit InboundMessageInput.supervisor
  ingestInboundMessage(home, { text: 'to beta', supervisor: 'beta', externalId: 'e1' });
  assert.equal(openSupervisorInbox(home, { supervisor: 'beta' }).pending().length, 1);
  assert.equal(openSupervisorInbox(home).pending().length, 0);

  // 2) Slug fallback via resolveSupervisorForSlugSync
  ingestInboundMessage(home, { text: 'to alpha via slug', slug: pAlpha.slug, externalId: 'e2' });
  assert.equal(openSupervisorInbox(home, { supervisor: 'alpha' }).pending().length, 1);

  // 3) Webhook server ?supervisor= query param
  const server = await startInboundWebhookServer({ home, port: 0 });
  t.after(() => server.close());

  const resQuery = await fetch(`${server.url}?supervisor=beta`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'via query param', externalId: 'e3' }),
  });
  assert.equal(resQuery.status, 200);
  assert.equal(openSupervisorInbox(home, { supervisor: 'beta' }).pending().length, 2);

  // 4) Invalid ?supervisor= returns 400
  const resBad = await fetch(`${server.url}?supervisor=../bad`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'bad supervisor', externalId: 'e4' }),
  });
  assert.equal(resBad.status, 400);
});
