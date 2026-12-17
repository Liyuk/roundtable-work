import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createForgeClient } from '../../runtime/forge-github.ts';
import { CONFIG_REFUSAL, doctor, runLoop } from '../../runtime/pipeline.ts';
import { writeActiveSha } from '../../runtime/upgrade.ts';

function captureStream() {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (chunk) => { text += chunk.toString(); });
  return { stream, text: () => text };
}

function makeLayout(t) {
  const root = mkdtempSync(join(tmpdir(), 'rt-heartbeat-'));
  const workspace = join(root, 'workspace');
  const releases = join(root, 'releases');
  const binDir = join(releases, 'sha1234', 'bin');
  const pathBin = join(root, 'bin');
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(pathBin, { recursive: true });
  const entryPath = join(binDir, 'roundtable.ts');
  writeFileSync(entryPath, '// entry\n');
  writeFileSync(join(pathBin, 'grok'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(pathBin, 'grok'), 0o755);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace, releases, entryPath, pathEntries: [pathBin] };
}

function baseSettings(overrides = {}) {
  const role = { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' };
  return {
    version: 1,
    e2e: { command: 'node -e 0', timeoutMs: 600000, checkName: 'e2e' },
    roles: { implementer: role, reviewer: role, fixer: role },
    limits: {
      usageCap: 100000, acceptanceRounds: 3, reviewTimeoutMs: 600000, localCheckMs: 600000,
      pollMs: 300000, cycleDeadlineMs: 3600000, maxTurns: 8, usagePausePercent: 90, implementerAttempts: 3,
    },
    merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['ci'] },
    upgrade: { follow: false },
    ...overrides,
  };
}

function makeForge(opts = {}) {
  const updates = [];
  return {
    updates,
    async listOpenIssues() { return opts.issues ?? []; },
    async getIssue(number) { return (opts.issues ?? []).find((i) => i.number === number) ?? null; },
    async addComment() {},
    async findPullRequestForBranch() { return null; },
    async createPullRequest() { return { number: 1 }; },
    async updateIssueBody(number, body) {
      if (opts.failWith) throw opts.failWith;
      updates.push({ number, body });
    },
  };
}

test('doctor accepts optional heartbeat.issue and rejects invalid values', async (t) => {
  const layout = makeLayout(t);
  await doctor({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings(),
    pathEntries: layout.pathEntries,
  });
  await doctor({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 42 } }),
    pathEntries: layout.pathEntries,
  });
  await assert.rejects(
    doctor({
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 0 } }),
      pathEntries: layout.pathEntries,
    }),
    (err) => err.code === CONFIG_REFUSAL,
  );
});

test('when heartbeat.issue is unset, runLoop does nothing', async (t) => {
  const layout = makeLayout(t);
  const forge = makeForge();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings(),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 12,
    usagePauseAt: new Date('2026-12-08T00:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  });
  assert.equal(code, 0);
  assert.equal(forge.updates.length, 0);
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json')), false);
});

test('heartbeat writes exact 6-line body with pin, last_poll, eligible, claim, usage, and starts_last_hour', async (t) => {
  const layout = makeLayout(t);
  await writeActiveSha(layout.releases, 'deadbeef1234');
  const now = new Date('2026-12-08T01:00:00.000Z');
  const nowMs = now.getTime();
  writeFileSync(
    join(layout.workspace, '.roundtable', 'state', 'starts.jsonl'),
    `${nowMs - 4_000_000}\n${nowMs - 120_000}\n${nowMs - 30_000}\n`,
  );
  const forge = makeForge({
    issues: [
      { number: 16, body: 'Requirement: #15\nExpected: exit 0\nTest: test/a.test.mjs', labels: ['rt:go'] },
      { number: 15, body: 'Requirement root', labels: ['rt:requirement'] },
    ],
  });
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 99 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 12,
    usagePauseAt: now,
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  });
  assert.equal(code, 0);
  assert.equal(forge.updates.length, 1);
  assert.equal(forge.updates[0].number, 99);
  assert.equal(
    forge.updates[0].body,
    [
      'pin: deadbeef1234',
      'last_poll: 2026-12-08T01:00:00.000Z',
      'eligible: 1',
      'claim: 16',
      'usage: 12%',
      'starts_last_hour: 2',
    ].join('\n'),
  );
  const saved = JSON.parse(readFileSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json'), 'utf8'));
  assert.equal(saved.timestamp, '2026-12-08T01:00:00.000Z');
});

test('heartbeat formats none pin, idle claim, and paused usage', async (t) => {
  const layout = makeLayout(t);
  const forge = makeForge();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 7 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 95,
    usagePauseAt: new Date('2026-12-08T02:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  });
  assert.equal(code, 0);
  assert.equal(
    forge.updates[0].body,
    [
      'pin: none',
      'last_poll: 2026-12-08T02:00:00.000Z',
      'eligible: 0',
      'claim: idle',
      'usage: paused (95% >= 90%)',
      'starts_last_hour: 0',
    ].join('\n'),
  );
});

test('heartbeat throttles to once per 15 minutes except always writes on first cycle after a start', async (t) => {
  const layout = makeLayout(t);
  const t0 = new Date('2026-12-08T03:00:00.000Z');
  writeFileSync(
    join(layout.workspace, '.roundtable', 'state', 'heartbeat.json'),
    JSON.stringify({ timestamp: new Date(t0.getTime() - 2 * 60_000).toISOString() }),
  );
  const forge = makeForge();
  const baseCtx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 5 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 10,
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  };

  // First cycle after start always writes despite 2m-old heartbeat.json.
  await runLoop({ ...baseCtx, usagePauseAt: t0 });
  assert.equal(forge.updates.length, 1);

  // 10 minutes later: throttled.
  await runLoop({ ...baseCtx, usagePauseAt: new Date(t0.getTime() + 10 * 60_000) });
  assert.equal(forge.updates.length, 1);

  // 15 minutes later: writes again.
  await runLoop({ ...baseCtx, usagePauseAt: new Date(t0.getTime() + 15 * 60_000) });
  assert.equal(forge.updates.length, 2);
});

test('failed heartbeat edit logs one stderr line and never stops the loop or journals', async (t) => {
  const layout = makeLayout(t);
  const forge = makeForge({ failWith: new Error('network down\nretry later') });
  const stderr = captureStream();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 88 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 10,
    usagePauseAt: new Date('2026-12-08T04:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: stderr.stream,
  });
  assert.equal(code, 0);
  const errLines = stderr.text().trim().split('\n');
  assert.equal(errLines.length, 1);
  assert.match(errLines[0], /heartbeat.*network down/);
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json')), false);
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'inbox.jsonl')), false);
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'actions.jsonl')), false);
});

test('failed heartbeat edit writes solosteward: heartbeat edit failed: prefix to stderr', async (t) => {
  const layout = makeLayout(t);
  const forge = makeForge({ failWith: new Error('edit rejected') });
  const stderr = captureStream();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 88 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 10,
    usagePauseAt: new Date('2026-12-08T04:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: stderr.stream,
  });
  assert.equal(code, 0);
  assert.equal(stderr.text(), 'solosteward: heartbeat edit failed: edit rejected\n');
});

test('github forge updateIssueBody invokes gh issue edit with --body', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-gh-hb-'));
  const binDir = join(root, 'bin');
  const logPath = join(root, 'gh.ndjson');
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, 'gh');
  writeFileSync(ghPath, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`);
  chmodSync(ghPath, 0o755);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const forge = await createForgeClient({ workspace: root, gh: ghPath });
  await forge.updateIssueBody(42, 'pin: none\nlast_poll: 2026-12-08T00:00:00.000Z');
  const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(calls, [['issue', 'edit', '42', '--body', 'pin: none\nlast_poll: 2026-12-08T00:00:00.000Z']]);
});
