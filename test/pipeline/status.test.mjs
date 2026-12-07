import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { examScorerScriptPath, main } from '../../runtime/cli.ts';
import { openActions } from '../../runtime/completion.ts';
import {
  formatExamCounters,
  scoreExamCounters,
} from '../../scripts/v2-exam-scorer.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const SCORER = examScorerScriptPath(repoRoot);

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-status-ws-'));
  gitInit(workspace);
  const install = mkdtempSync(join(tmpdir(), 'rt-status-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify({ version: 1 }));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
  });
  return { workspace, entryPath };
}

function appendInboxRow(workspace, row, at) {
  const file = join(workspace, '.roundtable', 'state', 'inbox.jsonl');
  appendFileSync(file, `${JSON.stringify({ type: 'row', ...row, at })}\n`);
}

function appendActionRow(workspace, row, at) {
  const file = join(workspace, '.roundtable', 'state', 'actions.jsonl');
  appendFileSync(file, `${JSON.stringify({ type: 'row', ...row, at })}\n`);
}

test('exam scorer formats the five counter labels', () => {
  const text = formatExamCounters({
    mergesPerDay: 'none',
    firstPassRate: 'n/a',
    tokensPerMergedPr: 'n/a',
    restartBudgetExhaustions: 0,
    acceptanceRounds: 'none',
  });
  assert.match(text, /merges per day:/);
  assert.match(text, /first-pass rate:/);
  assert.match(text, /tokens per merged pull request:/);
  assert.match(text, /restart-budget exhaustions:/);
  assert.match(text, /acceptance rounds per requirement:/);
});

test('exam scorer scores merges, first-pass, tokens, restart budget, and acceptance rounds', () => {
  const t0 = Date.parse('2026-12-07T12:00:00.000Z');
  const t1 = Date.parse('2026-12-07T18:00:00.000Z');
  const t2 = Date.parse('2026-12-08T10:00:00.000Z');
  const scores = scoreExamCounters({
    inboxRows: [
      { id: 'implementer:run:10', kind: 'implementer_run', body: { issue: 10, usage: { input: 100, output: 50, parseOk: true } }, at: t0 - 1000 },
      { id: 'implementer:run:11', kind: 'implementer_run', body: { issue: 11, usage: { input: 200, output: 100, parseOk: true } }, at: t0 },
      { id: 'review:aaa', kind: 'review', body: { issue: 12, verdict: 'reject' }, at: t0 },
      { id: 'fixer:run:13', kind: 'fixer_run', body: { issue: 13, usage: { input: 10, output: 5, parseOk: true } }, at: t0 },
      { id: 'restart:1', kind: 'restart_budget_exhaustion', body: {}, at: t0 },
    ],
    actionRows: [
      { id: 'merge:a', kind: 'merge', body: { issue: 10, pull: 1 }, at: t0 },
      { id: 'merge:b', kind: 'merge', body: { issue: 11, pull: 2 }, at: t1 },
      { id: 'merge:c', kind: 'merge', body: { issue: 12, pull: 3 }, at: t2 },
      { id: 'merge:d', kind: 'merge', body: { issue: 13, pull: 4 }, at: t2 },
      { id: 'round:100:1', kind: 'accept_round', body: { requirement: 100, round: 1 }, at: t0 },
      { id: 'round:100:2', kind: 'accept_round', body: { requirement: 100, round: 2 }, at: t1 },
      { id: 'round:200:1', kind: 'accept_round', body: { requirement: 200, round: 1 }, at: t2 },
    ],
  });
  assert.equal(scores.mergesPerDay, '2026-12-07=2, 2026-12-08=2');
  assert.equal(scores.firstPassRate, '0.500 (2/4)');
  assert.equal(scores.tokensPerMergedPr, '116');
  assert.equal(scores.restartBudgetExhaustions, 1);
  assert.equal(scores.acceptanceRounds, '#100=2, #200=1');
});

test('roundtable status shells out to the exam scorer and prints its counters', async (t) => {
  const layout = pinLayout(t);
  const day = Date.parse('2026-12-07T00:00:00.000Z');
  appendInboxRow(layout.workspace, {
    id: 'implementer:run:7',
    kind: 'implementer_run',
    body: { issue: 7, usage: { input: 40, output: 10, parseOk: true } },
  }, day);
  appendInboxRow(layout.workspace, { id: 'poll:1', kind: 'poll', body: {} }, day + 1);
  appendActionRow(layout.workspace, {
    id: 'merge:head7',
    kind: 'merge',
    body: { issue: 7, pull: 9 },
  }, day);

  const spawns = [];
  const stdout = { write: (text) => { lines.push(text); } };
  const lines = [];
  const code = await main(['status', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    stdout,
    spawnFn: (command, args, options) => {
      spawns.push({ command, args, options });
      assert.equal(command, process.execPath);
      assert.equal(args[0], SCORER);
      assert.equal(args[1], '--workspace');
      assert.equal(args[2], layout.workspace);
      return {
        on(event, fn) {
          if (event === 'close') {
            fn(0, null);
          }
        },
        stdout: {
          on(event, fn) {
            if (event === 'data') {
              fn(Buffer.from(formatExamCounters({
                mergesPerDay: '2026-12-07=1',
                firstPassRate: '1.000 (1/1)',
                tokensPerMergedPr: '50',
                restartBudgetExhaustions: 0,
                acceptanceRounds: 'none',
              }) + '\n'));
            }
          },
        },
      };
    },
  });
  assert.equal(code, 0);
  const out = lines.join('');
  assert.match(out, /^version: /m);
  assert.match(out, /^lastJournal: poll poll:1/m);
  assert.match(out, /merges per day:/);
  assert.match(out, /first-pass rate:/);
  assert.match(out, /tokens per merged pull request:/);
  assert.match(out, /restart-budget exhaustions:/);
  assert.match(out, /acceptance rounds per requirement:/);
  assert.equal(spawns.length, 1);
});

test('roundtable status uses the real scorer on fixture journals', async (t) => {
  const layout = pinLayout(t);
  const at = Date.parse('2026-12-06T08:00:00.000Z');
  appendInboxRow(layout.workspace, {
    id: 'implementer:run:3',
    kind: 'implementer_run',
    body: { issue: 3, usage: { input: 30, output: 20, parseOk: true } },
  }, at - 10);
  appendActionRow(layout.workspace, {
    id: 'merge:h3',
    kind: 'merge',
    body: { issue: 3, pull: 30 },
  }, at);
  appendActionRow(layout.workspace, {
    id: 'accept:9:1',
    kind: 'accept_round',
    body: { requirement: 9, round: 1 },
  }, at + 10);

  const lines = [];
  const code = await main(['status', '--workspace', layout.workspace], {
    entryPath: join(repoRoot, 'bin/roundtable.ts'),
    stdout: { write: (text) => { lines.push(text); } },
  });
  assert.equal(code, 0);
  const out = lines.join('');
  assert.match(out, /merges per day: 2026-12-06=1/);
  assert.match(out, /first-pass rate: 1\.000 \(1\/1\)/);
  assert.match(out, /tokens per merged pull request: 50/);
  assert.match(out, /restart-budget exhaustions: 0/);
  assert.match(out, /acceptance rounds per requirement: #9=1/);
});