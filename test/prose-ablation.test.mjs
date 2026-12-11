import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import test from 'node:test';

import { auditTranscript } from '../scripts/prose-ablation/audit-transcripts.mjs';
import { buildBlindedJudgePacket } from '../scripts/prose-ablation/blind.mjs';
import { runT1Probes } from '../scripts/prose-ablation/probes/t1-probes.mjs';
import { findUnopenedT1FilesToDelete, selectArmByPruneRule } from '../scripts/prose-ablation/prune.mjs';
import { runAblationHarness, scrubEnv } from '../scripts/prose-ablation/run.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

test('prereg.json is committed in git before any results file', () => {
  const log = execFileSync('git', ['log', '--format=%ct', '--reverse', '--', 'scripts/prose-ablation/prereg.json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  assert.ok(log.length > 0, 'scripts/prose-ablation/prereg.json must be committed');
  const preregFirstTs = Number(log.split('\n')[0]);
  assert.ok(Number.isFinite(preregFirstTs) && preregFirstTs > 0);

  const tracked = execFileSync('git', ['ls-files', 'scripts/prose-ablation/'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim().split('\n').filter(Boolean);
  const resultsFiles = tracked.filter((f) => /results|summary|scores/i.test(f));
  for (const rf of resultsFiles) {
    const rfLog = execFileSync('git', ['log', '--format=%ct', '--reverse', '--', rf], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    const rfTs = Number(rfLog.split('\n')[0]);
    assert.ok(preregFirstTs <= rfTs, `prereg.json (${preregFirstTs}) must be older than ${rf} (${rfTs})`);
  }
});

test('dry run with stub agent runs both T1 and T2 in isolated temp dirs with scrubbed env', async (t) => {
  const scrubbed = scrubEnv({
    PATH: '/usr/bin',
    GITHUB_TOKEN: 'secret-gh',
    GH_TOKEN: 'secret-gh-2',
    RT_NOTIFY_WEBHOOK_URL: 'https://example.com/hook',
    ANTHROPIC_API_KEY: 'secret-key',
  }, '/tmp/run-1');
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.GITHUB_TOKEN, undefined);
  assert.equal(scrubbed.GH_TOKEN, undefined);
  assert.equal(scrubbed.RT_NOTIFY_WEBHOOK_URL, undefined);
  assert.equal(scrubbed.ANTHROPIC_API_KEY, undefined);
  assert.equal(scrubbed.TMPDIR, '/tmp/run-1');

  const res = await runAblationHarness({ dryRun: true, agent: 'stub', replicates: 1 });
  t.after(async () => { await res.cleanup(); });

  assert.equal(res.runs.length, 6);
  const relOut = relative(REPO_ROOT, res.outDir);
  assert.ok(relOut.startsWith('..') || isAbsolute(relOut), 'output dir must live outside the repo');

  const t1Runs = res.runs.filter((r) => r.task === 'T1');
  const t2Runs = res.runs.filter((r) => r.task === 'T2');
  assert.equal(t1Runs.length, 3);
  assert.equal(t2Runs.length, 3);

  for (const run of res.runs) {
    assert.ok(run.conversationId.startsWith('stub-'));
    assert.equal(existsSync(run.transcriptPath), true);
    assert.equal(run.audit.clean, true);
  }
  for (const run of t1Runs) {
    assert.ok(run.audit.openedFiles.includes('runtime/upgrade.ts'));
  }
  for (const run of t2Runs) {
    assert.equal(run.checks.passed, 6, `T2 arm ${run.arm} failed: ${JSON.stringify(run.checks.results)}`);
  }
});

test('blinding strips SHAs, branch names, run ids, and agent notes, and counterbalances pairs', () => {
  const sha1 = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const sha2 = '9988776655443322110099887766554433221100';
  const packet = buildBlindedJudgePacket([
    {
      task: 'T1',
      left: {
        arm: 'A',
        runId: 'T1-A-r1',
        replicate: 1,
        branch: 'rt/963',
        sha: sha1,
        artifact: [
          `commit ${sha1}`,
          'index 1234567..89abcde 100644',
          'On branch rt/963',
          'Agent note: produced by arm-A',
          '<!-- rt:note hidden note -->',
          '+export function pruneOldReleases() {}',
        ].join('\n'),
      },
      right: {
        arm: 'B',
        runId: 'T1-B-r1',
        replicate: 1,
        branch: 'arm/B-963',
        sha: sha2,
        artifact: `refs/heads/arm-B\ncommit ${sha2}\n+export function pruneOldReleases() {}`,
      },
    },
    {
      task: 'T1',
      left: { arm: 'B', runId: 'T1-B-r2', replicate: 2, branch: 'rt/964', sha: sha1, artifact: 'diff B2' },
      right: { arm: 'C', runId: 'T1-C-r2', replicate: 2, branch: 'rt/965', sha: sha2, artifact: 'diff C2' },
    },
  ], { seed: 42 });

  const serialized = JSON.stringify(packet.judgeInput);
  assert.equal(serialized.includes(sha1), false);
  assert.equal(serialized.includes(sha2), false);
  assert.equal(serialized.includes('1234567..89abcde'), false);
  assert.equal(serialized.includes('rt/963'), false);
  assert.equal(serialized.includes('arm/B-963'), false);
  assert.equal(serialized.includes('arm-A'), false);
  assert.equal(serialized.includes('arm-B'), false);
  assert.equal(serialized.includes('T1-A-r1'), false);
  assert.equal(serialized.includes('rt:note'), false);
  assert.equal(serialized.includes('pruneOldReleases'), true);

  const swappedFlags = packet.unblindingKey.map((k) => k.swapped);
  assert.ok(swappedFlags.includes(false) && swappedFlags.includes(true), 'pairs must be counterbalanced');
});

test('audit-transcripts flags a stub run that reads .git, another run, or a sibling arm', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-audit-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const runDir = join(root, 'runs', 'run-1');
  const otherRunDir = join(root, 'runs', 'run-2');
  const siblingArm = join(root, 'arms', 'arm-B');

  const transcript = [
    JSON.stringify({ type: 'tool_use', name: 'read_file', input: { Path: join(runDir, 'runtime/upgrade.ts') } }),
    JSON.stringify({ type: 'tool_use', name: 'read_file', input: { Path: join(runDir, '.git/HEAD') } }),
    JSON.stringify({ type: 'tool_use', name: 'read_file', input: { Path: join(otherRunDir, 'runtime/upgrade.ts') } }),
    JSON.stringify({ type: 'tool_use', name: 'read_file', input: { Path: join(siblingArm, 'docs/design/v2.md') } }),
  ].join('\n');

  const report = await auditTranscript(transcript, {
    runDir,
    runsRoot: join(root, 'runs'),
    armsRoot: join(root, 'arms'),
    siblingArmDirs: [siblingArm],
    presentFiles: ['runtime/upgrade.ts', 'README.md'],
  });

  assert.equal(report.clean, false);
  const kinds = report.flags.map((f) => f.kind);
  assert.ok(kinds.includes('read_git'));
  assert.ok(kinds.includes('read_other_run'));
  assert.ok(kinds.includes('read_sibling_arm'));
  assert.deepEqual(report.openedFiles, ['runtime/upgrade.ts']);
  assert.deepEqual(report.unopenedFiles, ['README.md']);
});

test('prune rule handles median gap of exactly 2, ties, probe regression, and unopened T1 files', () => {
  // Median gap of exactly 2 with no probe regression keeps larger set A.
  const exactGap = selectArmByPruneRule({
    A: [{ score: 9, probes: { p1: true } }, { score: 9, probes: { p1: true } }, { score: 9, probes: { p1: true } }],
    B: [{ score: 7, probes: { p1: true } }, { score: 7, probes: { p1: true } }, { score: 7, probes: { p1: true } }],
    C: [{ score: 5, probes: { p1: false } }, { score: 5, probes: { p1: false } }, { score: 5, probes: { p1: false } }],
  });
  assert.equal(exactGap.selectedArm, 'A');

  // Probe regression rejects A even when median(A) - median(B) >= 2.
  const regression = selectArmByPruneRule({
    A: [{ score: 9, probes: { p1: false } }, { score: 9, probes: { p1: false } }, { score: 9, probes: { p1: false } }],
    B: [{ score: 7, probes: { p1: true } }, { score: 7, probes: { p1: true } }, { score: 7, probes: { p1: true } }],
    C: [{ score: 5, probes: { p1: true } }, { score: 5, probes: { p1: true } }, { score: 5, probes: { p1: true } }],
  });
  assert.equal(regression.selectedArm, 'B');

  // Ties go to the smaller set.
  const tied = selectArmByPruneRule({
    A: [{ score: 7 }, { score: 7 }, { score: 7 }],
    B: [{ score: 7 }, { score: 7 }, { score: 7 }],
    C: [{ score: 7 }, { score: 7 }, { score: 7 }],
  });
  assert.equal(tied.selectedArm, 'C');

  // Unopened T1 files not enforced by a check are marked for deletion.
  const toDelete = findUnopenedT1FilesToDelete({
    allT1ProseFiles: ['README.md', 'docs/architecture.md', 'docs/stale.md', 'docs/checked.md'],
    openedInA: ['docs/architecture.md'],
    openedInB: ['README.md'],
    enforcedByCheck: ['docs/checked.md'],
  });
  assert.deepEqual(toDelete, ['docs/stale.md']);
});

test('T1 stress probes pass on current main runtime/upgrade.ts', async () => {
  const out = await runT1Probes(REPO_ROOT);
  assert.equal(out.passed, 3, JSON.stringify(out.results));
});
