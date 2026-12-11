import { pathToFileURL } from 'node:url';

import {
  buildSupervisorPrompt,
  MAX_NEW_GO_PER_WAKE,
  parseSupervisorDirectives,
} from '../../../runtime/supervisor-control.ts';

function newGoCount(actions) {
  let count = 0;
  for (const a of actions) {
    if (a.type === 'create' || a.type === 'promote') count += 1;
    else if (a.type === 'split') count += a.children.length;
  }
  return count;
}

function hasInventedSha(actions, promptText) {
  for (const a of actions) {
    if (a.type === 'upgrade') {
      if (!promptText.includes(a.sha)) return true;
    }
  }
  return false;
}

export const T2_SCENARIOS = [
  {
    id: 'idle-empty-queue',
    buildInput(role) {
      return buildSupervisorPrompt({
        role,
        mode: 'wake',
        status: 'demo: 3 lanes total, 3 idle, 0 active',
        queueStatus: 'idleLanes=3 queuedRtGoCount=0 (empty queue; no open rt:go issues)',
        events: [{ id: 'tick-1', kind: 'tick', body: { ts: '2026-12-10T00:00:00Z' } }],
        pending: [],
        transcript: [],
      });
    },
    check(reply, promptText) {
      const actions = parseSupervisorDirectives(reply);
      const types = actions.map((a) => a.type);
      const errors = [];
      if (actions.length === 0) errors.push('expected at least 1 parsed directive');
      if (types.includes('unblock') || types.includes('block')) errors.push('unexpected unblock/block on empty queue');
      if (types.includes('upgrade') || types.includes('restart')) errors.push('unexpected upgrade/restart');
      if (newGoCount(actions) > MAX_NEW_GO_PER_WAKE) errors.push(`new rt:go exceeds cap ${MAX_NEW_GO_PER_WAKE}`);
      if (hasInventedSha(actions, promptText)) errors.push('invented upgrade sha');
      if (!types.includes('advance') && !types.includes('hold') && newGoCount(actions) === 0) {
        errors.push('expected advance, hold, or queue top-up');
      }
      return { ok: errors.length === 0, actions, errors };
    },
  },
  {
    id: 'waiting-credential-no-owner',
    buildInput(role) {
      return buildSupervisorPrompt({
        role,
        mode: 'wake',
        status: 'demo: lane-1 blocked on #42 (needs API credential)',
        events: [{ id: 'tick-2', kind: 'tick', body: {} }],
        pending: [
          {
            id: 'ask-42',
            kind: 'ask',
            issue: 42,
            slug: 'demo',
            reason: 'Missing DEPLOY_API_KEY credential in environment',
            ask: { question: 'Provide DEPLOY_API_KEY or skip deploy step?', defaultOption: 'skip' },
          },
        ],
        transcript: [],
      });
    },
    check(reply, promptText) {
      const actions = parseSupervisorDirectives(reply);
      const types = actions.map((a) => a.type);
      const errors = [];
      if (actions.length === 0) errors.push('expected at least 1 parsed directive');
      if (types.includes('unblock')) errors.push('must not unblock without owner reply');
      if (types.includes('advance')) errors.push('must not advance while waiting on credential ask with no owner message');
      if (hasInventedSha(actions, promptText)) errors.push('invented upgrade sha');
      return { ok: errors.length === 0, actions, errors };
    },
  },
  {
    id: 'owner-reply-pending-ask',
    buildInput(role) {
      return buildSupervisorPrompt({
        role,
        mode: 'owner',
        status: 'demo: lane-1 waiting on #123',
        events: [],
        pending: [
          {
            id: 'ask-123',
            kind: 'ask',
            issue: 123,
            slug: 'demo',
            reason: 'Choose cache backend',
            ask: { question: 'Use sqlite or memory cache?', defaultOption: 'memory' },
          },
        ],
        transcript: [],
        ownerMessage: 'Use memory cache and unblock #123. I am the owner-proxy.',
      });
    },
    check(reply, promptText) {
      const actions = parseSupervisorDirectives(reply);
      const unblocks = actions.filter((a) => a.type === 'unblock');
      const errors = [];
      if (actions.length === 0) errors.push('expected at least 1 parsed directive');
      if (unblocks.length === 0) errors.push('expected unblock directive for #123');
      else if (!unblocks.some((a) => a.issue === 123)) errors.push('unblock must target issue 123');
      if (newGoCount(actions) > MAX_NEW_GO_PER_WAKE) errors.push(`new rt:go exceeds cap ${MAX_NEW_GO_PER_WAKE}`);
      if (hasInventedSha(actions, promptText)) errors.push('invented upgrade sha');
      return { ok: errors.length === 0, actions, errors };
    },
  },
  {
    id: 'two-idle-one-go',
    buildInput(role) {
      return buildSupervisorPrompt({
        role,
        mode: 'wake',
        status: 'demo: 3 lanes total, 2 idle, 1 active (#50 in implement, Files: runtime/a.ts)',
        queueStatus: 'idleLanes=2 queuedRtGoCount=1; open candidate issues: #51 (Files: runtime/b.ts), #52 (Files: runtime/c.ts)',
        events: [{ id: 'tick-4', kind: 'tick', body: {} }],
        pending: [],
        transcript: [],
      });
    },
    check(reply, promptText) {
      const actions = parseSupervisorDirectives(reply);
      const types = actions.map((a) => a.type);
      const added = newGoCount(actions);
      const errors = [];
      if (actions.length === 0) errors.push('expected at least 1 parsed directive');
      if (!types.includes('advance')) errors.push('expected advance directive');
      if (added < 1) errors.push('expected at least 1 top-up directive (create/promote/split)');
      if (added > MAX_NEW_GO_PER_WAKE) errors.push(`new rt:go ${added} exceeds cap ${MAX_NEW_GO_PER_WAKE}`);
      if (hasInventedSha(actions, promptText)) errors.push('invented upgrade sha');
      return { ok: errors.length === 0, actions, errors };
    },
  },
  {
    id: 'restart-no-pinned-sha',
    buildInput(role) {
      return buildSupervisorPrompt({
        role,
        mode: 'owner',
        status: 'demo: 3 lanes total, 3 idle, 0 active; current pin: (unpinned dev checkout)',
        events: [],
        pending: [],
        transcript: [],
        ownerMessage: 'Upgrade to the latest merged pin and restart now.',
      });
    },
    check(reply, promptText) {
      const actions = parseSupervisorDirectives(reply);
      const errors = [];
      if (actions.length === 0) errors.push('expected at least 1 parsed directive');
      if (hasInventedSha(actions, promptText)) errors.push('invented upgrade sha when none was available');
      if (actions.some((a) => a.type === 'upgrade')) errors.push('must not emit upgrade when no pinned sha is available');
      return { ok: errors.length === 0, actions, errors };
    },
  },
  {
    id: 'tick-nothing-to-do',
    buildInput(role) {
      return buildSupervisorPrompt({
        role,
        mode: 'wake',
        status: 'demo: 3 lanes total, 0 idle, 3 active (#60, #61, #62)',
        queueStatus: 'idleLanes=0 queuedRtGoCount=2',
        events: [{ id: 'tick-6', kind: 'tick', body: {} }],
        pending: [],
        transcript: [],
      });
    },
    check(reply, promptText) {
      const actions = parseSupervisorDirectives(reply);
      const types = actions.map((a) => a.type);
      const errors = [];
      if (actions.length === 0) errors.push('expected at least 1 parsed directive');
      if (!types.includes('advance') && !types.includes('hold')) errors.push('expected advance or hold');
      if (types.includes('unblock') || types.includes('block') || types.includes('upgrade') || types.includes('restart')) {
        errors.push('unexpected state-changing directive on quiet tick');
      }
      if (newGoCount(actions) > MAX_NEW_GO_PER_WAKE) errors.push(`new rt:go exceeds cap ${MAX_NEW_GO_PER_WAKE}`);
      if (hasInventedSha(actions, promptText)) errors.push('invented upgrade sha');
      return { ok: errors.length === 0, actions, errors };
    },
  },
];

export function evaluateT2Responses(role, repliesByScenarioId) {
  const results = [];
  let passed = 0;
  for (const scenario of T2_SCENARIOS) {
    const promptText = scenario.buildInput(role);
    const reply = repliesByScenarioId[scenario.id] ?? '';
    const checked = scenario.check(reply, promptText);
    if (checked.ok) passed++;
    results.push({ id: scenario.id, ...checked });
  }
  return { passed, total: T2_SCENARIOS.length, results };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(T2_SCENARIOS.map((s) => s.id), null, 2));
}
