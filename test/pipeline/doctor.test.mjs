import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG_REFUSAL, doctor, runLoop } from '../../runtime/pipeline.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const MODULES = [
  'runtime/intake.ts',
  'runtime/inbox.ts',
  'runtime/pipeline.ts',
  'runtime/completion.ts',
  'runtime/outbox.ts',
];

function countLines(path) {
  return readFileSync(path, 'utf8').split('\n').length;
}

function validSettings(overrides = {}) {
  return {
    version: 1,
    e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
    roles: {
      implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    },
    limits: {
      usageCap: 100000,
      acceptanceRounds: 3,
      reviewTimeoutMs: 600000,
      localCheckMs: 600000,
      pollMs: 300000,
      cycleDeadlineMs: 3600000,
      maxTurns: 8,
      usagePausePercent: 90,
    },
    merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['check'] },
    upgrade: { follow: false },
    ...overrides,
  };
}

function writeProjectSettings(workspace, settings) {
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(settings));
}

function installGrokOnPath() {
  const bin = mkdtempSync(join(tmpdir(), 'rt-grok-'));
  const grok = join(bin, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  return bin;
}

async function runWith(layout, settings, extra = {}) {
  writeProjectSettings(layout.workspace, settings);
  const polled = { value: false };
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings,
    pathEntries: layout.pathEntries,
    polled,
    ...extra,
  });
  return { code, polled };
}

test('the five module files exist and their non-test line count is at most 3,000', () => {
  let total = 0;
  for (const rel of MODULES) {
    const path = join(repoRoot, rel);
    assert.ok(readFileSync(path, 'utf8').length > 0, rel);
    total += countLines(path);
  }
  assert.ok(total <= 3000, `module lines ${total}`);
});

test('empty merge.requiredChecks exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  const settings = validSettings({
    merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: [] },
  });
  const { code, polled } = await runWith(layout, settings);
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('empty end-to-end command exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  const settings = validSettings({ e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' } });
  const { code, polled } = await runWith(layout, settings);
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('a missing grok binary when a role dispatches to it exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  layout.pathEntries = [];
  const { code, polled } = await runWith(layout, validSettings());
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('a missing native runner when a role is native exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  const settings = validSettings({
    roles: {
      implementer: { mode: 'native' },
      reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    },
  });
  const { code, polled } = await runWith(layout, settings, { native: null });
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('a resolved entry inside the project checkout exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  const entryPath = join(layout.workspace, 'bin', 'roundtable');
  mkdirSync(join(layout.workspace, 'bin'), { recursive: true });
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  layout.entryPath = entryPath;
  const { code, polled } = await runWith(layout, validSettings());
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('doctor pass enters the loop once and polls', async (t) => {
  const layout = layoutFor(t);
  const { code, polled } = await runWith(layout, validSettings());
  assert.equal(code, 0);
  assert.equal(polled.value, true);
});

test('doctor with dispatch grok roles never invokes the native runner', async (t) => {
  const layout = layoutFor(t);
  const settings = validSettings();
  let nativeCalled = false;
  const native = {
    run: async () => {
      nativeCalled = true;
      throw new Error('native stub must not run for dispatch roles');
    },
  };
  await doctor({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings,
    pathEntries: layout.pathEntries,
    native,
  });
  assert.equal(nativeCalled, false);
});

function layoutFor(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = installGrokOnPath();
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}