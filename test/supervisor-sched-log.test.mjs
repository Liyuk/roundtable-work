import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  addProject,
  emptyState,
  projectDir,
  saveState,
} from '../runtime/registry.ts';
import { supervise } from '../runtime/supervisor.ts';

function mockForge() {
  return {
    async listIssues() {
      return [];
    },
    async findPull() {
      return null;
    },
    async checks() {
      return [];
    },
    async getIssue() {
      return null;
    },
  };
}

function readSchedLog(home, slug) {
  return readFileSync(join(projectDir(home, slug), 'state', 'sched.log'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean);
}

function readQueueSnapshots(home, slug) {
  return readFileSync(join(projectDir(home, slug), 'state', 'queue-snapshot.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('supervise emits start once per project on boot and preserves queue snapshots', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sched-start-'));
  try {
    const projA = await addProject(home, { slug: 'acme__alpha', owner: 'acme', repo: 'alpha', checkout: home });
    const projB = await addProject(home, { slug: 'acme__beta', owner: 'acme', repo: 'beta', checkout: home });
    await saveState(home, projA.slug, emptyState(1));
    await saveState(home, projB.slug, emptyState(1));

    const times = [
      Date.parse('2026-12-12T10:00:00.000Z'),
      Date.parse('2026-12-12T10:00:30.000Z'),
      Date.parse('2026-12-12T10:01:00.000Z'),
    ];
    let timeIdx = 0;
    let delivers = 0;

    const session = {
      async ensureAlive() {},
      async deliver() {
        delivers += 1;
        return delivers >= 2 ? { restart: true } : undefined;
      },
    };

    const code = await supervise({
      home,
      env: {},
      session,
      openForge: async () => mockForge(),
      cycleMs: 10,
      now: () => times[Math.min(timeIdx, times.length - 1)],
      sleep: async () => {
        timeIdx += 1;
      },
      // Force a second delivery after tick 1 by triggering heartbeat on tick 2.
      heartbeatMs: 1_000,
    });

    assert.equal(code, 75);
    for (const slug of [projA.slug, projB.slug]) {
      const lines = readSchedLog(home, slug);
      assert.equal(lines.length, 1, `expected only one start line for ${slug}, got: ${lines.join(' | ')}`);
      assert.equal(
        lines[0],
        `2026-12-12 10:00:00 UTC rt-sched start pid=${process.pid} dry=False once=False by=manual`,
      );
      const snapshots = readQueueSnapshots(home, slug);
      assert.equal(snapshots.length, 2);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise emits gap only when elapsed time exceeds threshold with rounded seconds', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sched-gap-'));
  try {
    const proj = await addProject(home, { slug: 'acme__alpha', owner: 'acme', repo: 'alpha', checkout: home });
    await saveState(home, proj.slug, emptyState(1));

    const t0 = Date.parse('2026-12-12T10:00:00.000Z');
    // cycleMs=10 -> gapThresholdMs = Math.max(20, 120_000) = 120_000
    const times = [
      t0,
      t0 + 60_000,          // normal tick (60s <= 120s) -> no gap
      t0 + 180_000,         // exact boundary (120s <= 120s) -> no gap
      t0 + 180_000 + 125_600, // exceeds threshold (125.6s > 120s) -> gap 126s
    ];
    let timeIdx = 0;
    let delivers = 0;

    const session = {
      async ensureAlive() {},
      async deliver() {
        delivers += 1;
        return delivers >= 4 ? { restart: true } : undefined;
      },
    };

    const code = await supervise({
      home,
      env: {},
      session,
      openForge: async () => mockForge(),
      cycleMs: 10,
      heartbeatMs: 1_000,
      now: () => times[Math.min(timeIdx, times.length - 1)],
      sleep: async () => {
        timeIdx += 1;
      },
    });

    assert.equal(code, 75);
    const lines = readSchedLog(home, proj.slug);
    assert.equal(lines.length, 2, `expected start + 1 gap line, got: ${lines.join(' | ')}`);
    assert.match(lines[0], /^2026-12-12 10:00:00 UTC rt-sched start pid=\d+ dry=False once=False by=manual$/);
    assert.equal(lines[1], '2026-12-12 10:05:05 UTC WARN scheduler cycle gap 126s');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise honors startBy override and keeps sched.log writes best-effort', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sched-best-effort-'));
  try {
    const projOk = await addProject(home, { slug: 'acme__ok', owner: 'acme', repo: 'ok', checkout: home });
    const projBad = await addProject(home, { slug: 'acme__bad', owner: 'acme', repo: 'bad', checkout: home });
    await saveState(home, projOk.slug, emptyState(1));
    await saveState(home, projBad.slug, emptyState(1));

    // Make sched.log a directory so appendFile fails.
    mkdirSync(join(projectDir(home, projBad.slug), 'state', 'sched.log'), { recursive: true });

    const code = await supervise({
      home,
      once: true,
      startBy: 'watchdog',
      now: () => Date.parse('2026-12-12T12:00:00.000Z'),
      openForge: async () => mockForge(),
      session: {
        async ensureAlive() {},
        async deliver() {},
      },
    });

    assert.equal(code, 0);
    const okLines = readSchedLog(home, projOk.slug);
    assert.equal(okLines.length, 1);
    assert.equal(
      okLines[0],
      `2026-12-12 12:00:00 UTC rt-sched start pid=${process.pid} dry=False once=False by=watchdog`,
    );
    // Queue snapshot still written for the project whose sched.log failed.
    assert.equal(readQueueSnapshots(home, projBad.slug).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
