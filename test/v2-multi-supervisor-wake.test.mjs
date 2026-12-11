import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../runtime/inbox.ts';
import {
  addProject,
  addSupervisor,
  bindProjectSupervisor,
  emptyState,
  loadSupervisorSession,
  saveState,
  saveSupervisorSession,
} from '../runtime/registry.ts';
import {
  createDefaultSupervisorSession,
  formatRegistryStatus,
  runRegisteredCycles,
  supervise,
  UPGRADE_RESTART_EXIT,
} from '../runtime/supervisor.ts';
import { laneStagesPath } from '../runtime/supervisor-control.ts';
import {
  loadSupervisorInboxCursor,
  openSupervisorInbox,
} from '../runtime/supervisor-inbox.ts';

function mockForge(issuesByRepo, initialIssues = []) {
  return {
    async listIssues() {
      return initialIssues;
    },
    async findPull() {
      return null;
    },
    async checks() {
      return [];
    },
    async getIssue(number) {
      return initialIssues.find((i) => i.number === number) ?? null;
    },
    ...issuesByRepo,
  };
}

function fakeBinding(decide = () => 'Noted.\n```roundtable-directives\n{"actions":[{"type":"hold","reason":"ok"}]}\n```\n') {
  const calls = [];
  const adapter = {
    name: 'fake',
    supportsJsonSchema: false,
    async run() {
      throw new Error('lane harness should not run inside supervisor');
    },
    async runSession(request) {
      calls.push(request);
      return {
        ok: true,
        sessionId: request.sessionId,
        text: decide(request, calls.length),
        retryable: false,
        timedOut: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  return { calls, binding: { adapter, model: 'fake-model', worktree: tmpdir() } };
}

test('supervise() wakes active supervisors independently and skips inactive named supervisors', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-multi-wake-'));
  try {
    const projA = await addProject(home, { slug: 'acme__alpha', owner: 'acme', repo: 'alpha', checkout: home });
    const projB = await addProject(home, { slug: 'acme__beta', owner: 'acme', repo: 'beta', checkout: home });
    await addSupervisor(home, 'alpha');
    await addSupervisor(home, 'unused');
    await bindProjectSupervisor(home, projA.slug, 'alpha');
    // projB stays on default

    await saveState(home, projA.slug, emptyState(1));
    await saveState(home, projB.slug, emptyState(1));

    let issuesA = [];
    let issuesB = [];
    const wakes = { default: [], alpha: [], unused: [] };
    let tickNum = 0;

    const code = await supervise({
      home,
      cycleMs: 1000,
      now: () => 1_700_000_000_000 + tickNum * 10_000,
      openForge: async (project) => {
        if (project.slug === projA.slug) {
          return mockForge({ listIssues: async () => issuesA });
        }
        return mockForge({ listIssues: async () => issuesB });
      },
      sleep: async () => {
        tickNum += 1;
        if (tickNum === 1) {
          // Tick 2: nothing changes -> neither wakes
          return;
        }
        if (tickNum === 2) {
          // Tick 3: only alpha's repo changes -> only alpha wakes
          issuesA = [{ number: 1, title: 'A1', body: '', labels: ['rt:go'], state: 'open' }];
          return;
        }
        if (tickNum === 3) {
          // Tick 4: only default's repo changes -> only default wakes
          issuesB = [{ number: 2, title: 'B1', body: '', labels: ['rt:go'], state: 'open' }];
          return;
        }
      },
      createSession: (sup) => ({
        async ensureAlive() {},
        async deliver(events) {
          wakes[sup].push(events.map((e) => e.id));
          if (tickNum === 3 && sup === 'default') {
            return { restart: true };
          }
          return {};
        },
      }),
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(wakes.unused.length, 0);
    // default woke on tick 0 (initial) and tick 3 (issuesB changed)
    assert.equal(wakes.default.length, 2);
    // alpha woke on tick 0 (initial) and tick 2 (issuesA changed)
    assert.equal(wakes.alpha.length, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runRegisteredCycles and createDefaultSupervisorSession scope advance and status strictly to target supervisor', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-multi-advance-'));
  try {
    const projDefault = await addProject(home, { slug: 'acme__def', owner: 'acme', repo: 'def', checkout: join(home, 'def-co') });
    const projAlpha = await addProject(home, { slug: 'acme__alp', owner: 'acme', repo: 'alp', checkout: join(home, 'alp-co') });
    await addSupervisor(home, 'alpha');
    await bindProjectSupervisor(home, projAlpha.slug, 'alpha');

    const advancedAlpha = [];
    await runRegisteredCycles(home, {
      supervisor: 'alpha',
      advanceProject: async (project) => {
        advancedAlpha.push(project.slug);
        return { restart: false };
      },
    });
    assert.deepEqual(advancedAlpha, [projAlpha.slug]);

    const advancedDefault = [];
    await runRegisteredCycles(home, {
      supervisor: 'default',
      advanceProject: async (project) => {
        advancedDefault.push(project.slug);
        return { restart: false };
      },
    });
    assert.deepEqual(advancedDefault, [projDefault.slug]);

    const { calls, binding } = fakeBinding(() => 'Advancing.\n```roundtable-directives\n{"actions":[{"type":"advance"}]}\n```\n');
    const sessionAdvanced = [];
    const alphaSession = createDefaultSupervisorSession(
      {
        supervisorBinding: binding,
        advanceProject: async (project) => {
          sessionAdvanced.push(project.slug);
          return { restart: false };
        },
      },
      home,
      'alpha',
    );
    await alphaSession.deliver([{ id: 't1', kind: 'tick', body: { at: '2026-01-01T00:00:00.000Z' } }]);
    assert.deepEqual(sessionAdvanced, [projAlpha.slug]);
    assert.equal(calls.length, 1);
    assert.match(calls[0].prompt, /acme\/alp/);
    assert.doesNotMatch(calls[0].prompt, /acme\/def/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise() routes global openInbox rows by supervisor/slug and broadcasts unscoped rows with per-supervisor cursors', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-multi-inbox-'));
  try {
    const projDefault = await addProject(home, { slug: 'acme__def', owner: 'acme', repo: 'def', checkout: home });
    const projAlpha = await addProject(home, { slug: 'acme__alp', owner: 'acme', repo: 'alp', checkout: home });
    await addSupervisor(home, 'alpha');
    await bindProjectSupervisor(home, projAlpha.slug, 'alpha');

    const inbox = openInbox(home);
    inbox.append({ id: 'row-sup-alpha', kind: 'webhook', body: { supervisor: 'alpha', msg: 'for alpha' } });
    inbox.append({ id: 'row-slug-def', kind: 'webhook', body: { slug: projDefault.slug, msg: 'for def' } });
    inbox.append({ id: 'row-broadcast', kind: 'webhook', body: { msg: 'for all' } });

    const delivered = { default: [], alpha: [] };
    let cycle = 0;

    const code = await supervise({
      home,
      inbox,
      cycleMs: 500,
      now: () => 1_700_000_000_000 + cycle * 1000,
      openForge: async () => mockForge(),
      sleep: async () => {
        cycle += 1;
      },
      createSession: (sup) => ({
        async ensureAlive() {},
        async deliver(events) {
          const nonTick = events.filter((e) => e.kind !== 'tick').map((e) => e.id);
          if (cycle === 0 && sup === 'alpha') {
            // Simulate alpha failing on first cycle before consuming row-sup-alpha & row-broadcast
            throw new Error('alpha transient failure');
          }
          delivered[sup].push(...nonTick);
          if (cycle === 1 && sup === 'alpha') {
            return { restart: true };
          }
          return {};
        },
      }),
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    // default received slug-scoped and broadcast on cycle 0, and did NOT re-receive broadcast on cycle 1
    assert.deepEqual(delivered.default, ['row-slug-def', 'row-broadcast']);
    // alpha failed on cycle 0, then received supervisor-scoped and broadcast on cycle 1
    assert.deepEqual(delivered.alpha, ['row-sup-alpha', 'row-broadcast']);

    // All targets consumed -> all three global rows marked applied
    const after = openInbox(home);
    assert.equal(after.applied('row-sup-alpha'), true);
    assert.equal(after.applied('row-slug-def'), true);
    assert.equal(after.applied('row-broadcast'), true);

    const defCursor = await loadSupervisorInboxCursor(home, 'default');
    const alphaCursor = await loadSupervisorInboxCursor(home, 'alpha');
    assert.ok(defCursor);
    assert.ok(alphaCursor);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise() activates named supervisor with 0 bound projects when it has pending inbox items', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-multi-pending-inbox-'));
  try {
    await addSupervisor(home, 'alpha');
    openSupervisorInbox(home, { supervisor: 'alpha' }).enqueue({
      id: 'notice-alpha-1',
      kind: 'message',
      sender: 'owner',
      text: 'ping alpha',
    });

    const woken = [];
    const code = await supervise({
      home,
      once: true,
      openForge: async () => mockForge(),
      createSession: (sup) => ({
        async ensureAlive() {},
        async deliver() {
          woken.push(sup);
          return {};
        },
      }),
    });

    assert.equal(code, 0);
    assert.deepEqual(woken, ['default', 'alpha']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise() uses ciPollMs if any active supervisor has a lane in ci-wait', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-multi-cipoll-'));
  try {
    const projDefault = await addProject(home, { slug: 'acme__def', owner: 'acme', repo: 'def', checkout: home });
    const projAlpha = await addProject(home, { slug: 'acme__alp', owner: 'acme', repo: 'alp', checkout: home });
    await addSupervisor(home, 'alpha');
    await bindProjectSupervisor(home, projAlpha.slug, 'alpha');

    // default is completely idle; alpha has a lane in ci-wait
    await saveState(home, projDefault.slug, emptyState(1));
    const alphaState = emptyState(1);
    alphaState.lanes[0].issue = 42;
    alphaState.lanes[0].stage = 'ci-wait';
    await saveState(home, projAlpha.slug, alphaState);

    const sleeps = [];
    let count = 0;

    const code = await supervise({
      home,
      cycleMs: 300_000,
      ciPollMs: 60_000,
      now: () => 1_700_000_000_000 + count * 60_000,
      openForge: async () => mockForge(),
      sleep: async (ms) => {
        sleeps.push(ms);
        count += 1;
        if (count === 1) {
          // Clear ci-wait on alpha for next iteration
          await saveState(home, projAlpha.slug, emptyState(1));
        }
      },
      createSession: (sup) => ({
        async ensureAlive() {},
        async deliver() {
          if (count === 1 && sup === 'alpha') {
            return { restart: true };
          }
          return {};
        },
      }),
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(sleeps, [60_000]);
    assert.equal(existsSync(laneStagesPath(home, 'alpha')), true);
    assert.equal(existsSync(laneStagesPath(home, 'default')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('createDefaultSupervisorSession isolates session.json, supervisor inbox consumption, and queueStatus by supervisor', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-multi-session-isolation-'));
  try {
    const projDefault = await addProject(home, { slug: 'acme__def', owner: 'acme', repo: 'def', checkout: join(home, 'def-co') });
    const projAlpha = await addProject(home, { slug: 'acme__alp', owner: 'acme', repo: 'alp', checkout: join(home, 'alp-co') });
    await addSupervisor(home, 'alpha');
    await bindProjectSupervisor(home, projAlpha.slug, 'alpha');

    // default has 2 idle lanes and a candidate issue; alpha has 2 idle lanes and its own candidate issue
    await saveState(home, projDefault.slug, emptyState(2));
    await saveState(home, projAlpha.slug, emptyState(2));

    const defNotice = openSupervisorInbox(home, { supervisor: 'default' }).enqueue({
      kind: 'message',
      sender: 'default-owner',
      question: 'message for default only',
    });
    const alphaNotice = openSupervisorInbox(home, { supervisor: 'alpha' }).enqueue({
      kind: 'message',
      sender: 'alpha-owner',
      question: 'message for alpha only',
    });

    const { calls, binding } = fakeBinding();
    const alphaSession = createDefaultSupervisorSession(
      {
        supervisorBinding: binding,
        openForge: async (project) => {
          if (project.slug === projDefault.slug) {
            return mockForge({}, [{ number: 101, title: 'Default candidate', body: '', labels: [], state: 'open' }]);
          }
          return mockForge({}, [{ number: 201, title: 'Alpha candidate', body: '', labels: [], state: 'open' }]);
        },
      },
      home,
      'alpha',
    );

    await alphaSession.ensureAlive();
    await alphaSession.deliver([{ id: 't1', kind: 'tick', body: { at: '2026-01-01T00:00:00.000Z' } }]);

    // session.json isolation: alpha has a saved session, default does not
    const alphaSaved = await loadSupervisorSession(home, 'alpha');
    const defaultSaved = await loadSupervisorSession(home, 'default');
    assert.ok(alphaSaved);
    assert.equal(alphaSaved.turnCount, 1);
    assert.equal(defaultSaved, null);

    // supervisor inbox consumption isolation: alpha's message was consumed, default's remains pending
    assert.equal(openSupervisorInbox(home, { supervisor: 'alpha' }).pending().length, 0);
    const defaultPending = openSupervisorInbox(home, { supervisor: 'default' }).pending();
    assert.equal(defaultPending.length, 1);
    assert.equal(defaultPending[0].id, defNotice.id);

    // prompt & queueStatus isolation: alpha saw its own message and candidate, not default's
    assert.equal(calls.length, 1);
    assert.ok(calls[0].prompt.includes(alphaNotice.id));
    assert.match(calls[0].prompt, /alpha-owner/);
    assert.doesNotMatch(calls[0].prompt, /default-owner/);
    assert.match(calls[0].prompt, /Alpha candidate/);
    assert.doesNotMatch(calls[0].prompt, /Default candidate/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatRegistryStatus preserves flat output for default-only, groups when named supervisors exist, and supports options.supervisor', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-multi-status-'));
  try {
    const projDef = await addProject(home, { slug: 'acme__def', owner: 'acme', repo: 'def', checkout: home });
    await saveState(home, projDef.slug, emptyState(1));
    await saveSupervisorSession(home, {
      sessionId: 'sess-def',
      lastTurnAt: null,
      status: 'idle',
      createdAt: '2026-01-01T00:00:00.000Z',
      turnCount: 2,
      harness: 'fake',
      model: 'm',
      lastError: null,
    });

    // Legacy flat output when only default exists
    const flat = await formatRegistryStatus(home);
    assert.doesNotMatch(flat, /^supervisor: /m);
    assert.match(flat, /^acme\/def\nlane 1\s+idle\n(?:lane \d+\s+idle\n)*supervisor\s+idle\s+sess-def\s+turns=2\n$/);

    // Add named supervisor and bind a second project
    const projAlpha = await addProject(home, { slug: 'acme__alp', owner: 'acme', repo: 'alp', checkout: home });
    await addSupervisor(home, 'alpha');
    await bindProjectSupervisor(home, projAlpha.slug, 'alpha');
    await saveState(home, projAlpha.slug, emptyState(1));
    await saveSupervisorSession(
      home,
      {
        sessionId: 'sess-alpha',
        lastTurnAt: null,
        status: 'running',
        createdAt: '2026-01-01T00:00:00.000Z',
        turnCount: 5,
        harness: 'fake',
        model: 'm',
        lastError: null,
      },
      'alpha',
    );

    const grouped = await formatRegistryStatus(home);
    assert.match(grouped, /^supervisor: default\nacme\/def\n/m);
    assert.match(grouped, /supervisor: alpha\nacme\/alp\n/m);
    assert.match(grouped, /sess-def/);
    assert.match(grouped, /sess-alpha/);

    // Scoped via options.supervisor
    const alphaOnly = await formatRegistryStatus(home, { supervisor: 'alpha' });
    assert.doesNotMatch(alphaOnly, /^supervisor: /m);
    assert.match(alphaOnly, /acme\/alp/);
    assert.match(alphaOnly, /sess-alpha/);
    assert.doesNotMatch(alphaOnly, /acme\/def/);
    assert.doesNotMatch(alphaOnly, /sess-def/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
