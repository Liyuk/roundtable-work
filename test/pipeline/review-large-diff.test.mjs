import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { boundReviewDiff, MAX_REVIEW_DIFF_BYTES, runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';

function deletedFileDiff(path, lineCount) {
  const removed = Array.from({ length: lineCount }, (_, i) => `-deleted line ${i} ${'x'.repeat(80)}`).join('\n');
  return [
    `diff --git a/${path} b/${path}`,
    'deleted file mode 100644',
    'index 1111111..0000000',
    `--- a/${path}`,
    '+++ /dev/null',
    `@@ -1,${lineCount} +0,0 @@`,
    removed,
    '',
  ].join('\n');
}

function modifiedFileDiff(path, lineCount, char = 'a') {
  const added = Array.from({ length: lineCount }, (_, i) => `+added line ${i} ${char.repeat(80)}`).join('\n');
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,1 +1,${lineCount} @@`,
    added,
    '',
  ].join('\n');
}

test('boundReviewDiff returns small diffs unchanged', () => {
  const small = modifiedFileDiff('src/app.ts', 5);
  assert.equal(boundReviewDiff(small), small);
});

test('boundReviewDiff collapses deleted-file hunks when diff exceeds limit', () => {
  const bigDeleted = deletedFileDiff('legacy/huge-deleted.txt', 2500);
  const kept = modifiedFileDiff('src/kept.ts', 3);
  const combined = bigDeleted + kept;
  assert.ok(Buffer.byteLength(combined, 'utf8') > MAX_REVIEW_DIFF_BYTES);

  const bounded = boundReviewDiff(combined);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= MAX_REVIEW_DIFF_BYTES);
  assert.match(bounded, /deleted file hunk collapsed \(2500 deleted lines\)/);
  assert.match(bounded, /git diff/);
  assert.ok(bounded.includes('diff --git a/src/kept.ts b/src/kept.ts'));
  assert.ok(bounded.includes('+added line 0'));
});

test('boundReviewDiff truncates oversized non-deleted diffs and multi-byte UTF-8 within maxBytes', () => {
  const bigAdded = modifiedFileDiff('src/generated.ts', 3000, '€');
  assert.ok(Buffer.byteLength(bigAdded, 'utf8') > MAX_REVIEW_DIFF_BYTES);

  const bounded = boundReviewDiff(bigAdded);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= MAX_REVIEW_DIFF_BYTES);
  assert.match(bounded, /\[diff truncated: \d+ bytes exceeded \d+ byte inline limit\. Inspect the full diff in the worktree via `git diff`\.\]/);
});

test('review() bounds a >1.6 MB PR diff before spawning agy reviewer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-review-large-diff-'));
  try {
    const state = emptyState(1);
    const config = defaultProjectConfig();
    config.lanes = 1;
    config.requiredChecks = [];
    for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
      config.roles[name] = { harness: 'agy', model: 'fake-model', effort: 'low' };
    }

    const issue = {
      number: 1011,
      title: 'Bound large PR diffs in review()',
      body: 'Keep reviewer prompt below ARG_MAX.',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-12-10T00:00:00.000Z',
    };
    const pr = {
      number: 1007,
      branch: 'rt/1011',
      headSha: 'head-1011',
      merged: false,
      body: 'Closes #1011\n',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
    };

    state.lanes[0] = {
      ...state.lanes[0],
      issue: 1011,
      title: issue.title,
      stage: 'review',
      fixRound: 0,
      failedRounds: 0,
      startedAt: '2026-12-10T00:00:00.000Z',
      pr: 1007,
      head: 'head-1011',
      reviewedHead: null,
    };

    // > 1.64 MB diff (mix of deleted files + large added file)
    const hugeDiff = deletedFileDiff('old/archive.sql', 18000) + modifiedFileDiff('src/main.ts', 5000);
    assert.ok(Buffer.byteLength(hugeDiff, 'utf8') > 1_640_000);

    const spawnCalls = [];
    const spawn = (command, args) => {
      spawnCalls.push({ command, args });
      const handle = {
        stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
        stderr: { on() {} },
        on(event, fn) { if (event === 'close') handle.onClose = fn; },
        kill() {},
      };
      queueMicrotask(() => {
        if (command === 'agy' && args[0] === 'usage') {
          handle.onOut?.(Buffer.from(''));
          handle.onClose?.(0, null);
          return;
        }
        handle.onOut?.(Buffer.from(JSON.stringify({
          status: 'SUCCESS',
          structured_output: {
            runId: 'rev-1011',
            status: 'ok',
            verdict: 'pass',
            head: 'head-1011',
            artifacts: [],
            evidence: ['checked'],
            usage: { input: 10, output: 5, parseOk: true },
          },
          usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 },
        })));
        handle.onClose?.(0, null);
      });
      return handle;
    };

    let mergedPr = null;
    const forge = {
      async listIssues() { return [issue]; },
      async openPull() { return pr; },
      async findPull() { return pr; },
      async checks() { return []; },
      async rerunChecks() {},
      async diff() { return hugeDiff; },
      async merge(number) { mergedPr = number; },
      async comment() {},
      async block() {},
      async label() {},
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'main-sha'; },
    };

    const git = {
      async ensureWorktree() { return join(root, 'wt'); },
      async removeWorktree() {},
      async head() { return 'head-1011'; },
      async commitAll() { return 'head-1011'; },
      async pushLane() {},
      async updateFromDefault() { return { status: 'ok', head: 'head-1011' }; },
      async resetToDefault() { return 'main-sha'; },
      async diffStat() { return { files: 1, lines: 10 }; },
      async changedFiles() { return ['src/main.ts']; },
    };

    await runLaneCycle({ state, config, forge, git, spawn, save: async () => {} });

    const reviewerCall = spawnCalls.find((c) => c.command === 'agy' && c.args.includes('-p'));
    assert.ok(reviewerCall, 'expected agy reviewer spawn call');
    const promptIdx = reviewerCall.args.indexOf('-p');
    const prompt = reviewerCall.args[promptIdx + 1];
    assert.ok(Buffer.byteLength(prompt, 'utf8') <= MAX_REVIEW_DIFF_BYTES + 4096);
    assert.match(prompt, /git diff/);
    assert.equal(mergedPr, 1007);
    assert.equal(state.lanes[0].stage, 'idle');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
