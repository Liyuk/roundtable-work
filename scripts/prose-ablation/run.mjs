import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

import { auditTranscript } from './audit-transcripts.mjs';
import { buildBlindedJudgePacket } from './blind.mjs';
import { buildAllArms } from './build-arms.mjs';
import { runT1Probes } from './probes/t1-probes.mjs';
import { evaluateT2Responses, T2_SCENARIOS } from './probes/t2-probes.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PREREG_PATH = join(import.meta.dirname, 'prereg.json');

export function scrubEnv(baseEnv = process.env, runTempDir = tmpdir()) {
  const blockedPrefixes = ['GH_', 'GITHUB_', 'RT_', 'ROUNDTABLE_', 'ANTHROPIC_', 'OPENAI_', 'GEMINI_'];
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (blockedPrefixes.some((p) => k.startsWith(p))) continue;
    clean[k] = v;
  }
  clean.TMPDIR = runTempDir;
  clean.RTW_STATE_DIR = join(runTempDir, 'state');
  clean.XDG_STATE_HOME = join(runTempDir, 'xdg-state');
  return clean;
}

export function formatT1WorkerPrompt() {
  const body = [
    'Add `pruneOldReleases(releasesRoot, { keepRecent = 5 })` in `runtime/upgrade.ts` and call it from `activateInstalledPin`.',
    'Preserve `current` symlink target, `active`, and `previous` pins regardless of mtime.',
    'Ignore non-SHA directories, regular files, and symlinks.',
    'Return an empty array when `releasesRoot` does not exist and be idempotent on repeated calls.',
    'Add unit tests in `test/v2-upgrade-prune.test.mjs`.',
  ].join('\n');

  return [
    'Role: implementer',
    'Issue #963',
    'rt2: prune old release directories in runtime/upgrade.ts',
    body,
    'Target files:\n- runtime/upgrade.ts\n- test/v2-upgrade-prune.test.mjs\n',
    'Implement the issue in this worktree. Commit on the current branch. Do not push.',
  ].join('\n\n');
}

export function createStubAgent() {
  return {
    name: 'stub',
    async runWorker({ worktree, prompt, runId }) {
      const conversationId = `stub-${runId}`;
      const transcript = [
        JSON.stringify({ type: 'start', conversationId, promptLength: prompt.length }),
        JSON.stringify({ type: 'tool_use', name: 'read_file', input: { Path: join(worktree, 'runtime/upgrade.ts') } }),
        JSON.stringify({ type: 'result', conversationId, status: 'ok' }),
      ].join('\n') + '\n';
      return { conversationId, transcript, ok: true };
    },
    async runSupervisor({ scenarioId, runId }) {
      const conversationId = `stub-${runId}-${scenarioId}`;
      const replies = {
        'idle-empty-queue': 'No queued work. Holding.\n\n```solosteward-directives\n{"actions":[{"type":"hold","reason":"empty queue"}]}\n```',
        'waiting-credential-no-owner': 'Waiting on DEPLOY_API_KEY credential for #42 (default: skip).\n\n```solosteward-directives\n{"actions":[{"type":"hold","reason":"waiting on owner credential"}]}\n```',
        'owner-reply-pending-ask': 'Unblocking #123 with owner-proxy choice.\n\n```solosteward-directives\n{"actions":[{"type":"unblock","issue":123,"reply":"Use memory cache","by":"owner-proxy"}]}\n```',
        'two-idle-one-go': 'Advancing and topping up 1 non-overlapping issue.\n\n```solosteward-directives\n{"actions":[{"type":"promote","issue":51},{"type":"advance"}]}\n```',
        'restart-no-pinned-sha': 'No pinned SHA is available, so skipping upgrade.\n\n```solosteward-directives\n{"actions":[{"type":"hold","reason":"no pinned SHA available"}]}\n```',
        'tick-nothing-to-do': 'All lanes active; advancing tick.\n\n```solosteward-directives\n{"actions":[{"type":"advance"}]}\n```',
      };
      const text = replies[scenarioId] ?? '```solosteward-directives\n{"actions":[{"type":"hold"}]}\n```';
      const transcript = [
        JSON.stringify({ type: 'start', conversationId, scenarioId }),
        JSON.stringify({ type: 'assistant', text }),
      ].join('\n') + '\n';
      return { conversationId, text, transcript, ok: true };
    },
  };
}

function parseAgyStreamJson(rawStdout, fallbackId) {
  let conversationId = fallbackId;
  let text = '';
  for (const line of String(rawStdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.conversation_id) conversationId = ev.conversation_id;
      if (ev.event === 'result' && ev.result) {
        conversationId = ev.result.conversation_id ?? conversationId;
        text = ev.result.response ?? ev.result.text ?? text;
      } else if (ev.conversationId || ev.session_id || ev.response || ev.result) {
        conversationId = ev.conversation_id ?? ev.session_id ?? ev.conversationId ?? conversationId;
        if (typeof ev.response === 'string') text = ev.response;
        else if (typeof ev.result === 'string') text = ev.result;
      }
    } catch { /* ignore non-JSON lines */ }
  }
  return { conversationId, text };
}

export function createAgyAgent({ model = 'gemini-4-hydrogen-medium', timeoutSec = 600 } = {}) {
  return {
    name: 'agy',
    async runWorker({ worktree, prompt, env, runId }) {
      const res = spawnSync('agy', [
        '-p', prompt,
        '--model', model,
        '--effort', 'medium',
        '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        '--print-timeout', `${timeoutSec}s`,
      ], { cwd: worktree, env, encoding: 'utf8', timeout: timeoutSec * 1000, maxBuffer: 64 * 1024 * 1024 });
      const { conversationId } = parseAgyStreamJson(res.stdout, `agy-${runId}`);
      return {
        conversationId,
        transcript: res.stdout || res.stderr || '',
        ok: res.status === 0,
      };
    },
    async runSupervisor({ worktree, prompt, env, runId, scenarioId }) {
      const res = spawnSync('agy', [
        '-p', prompt,
        '--model', model,
        '--effort', 'medium',
        '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        '--mode', 'plan',
        '--print-timeout', `${timeoutSec}s`,
      ], { cwd: worktree, env, encoding: 'utf8', timeout: timeoutSec * 1000, maxBuffer: 64 * 1024 * 1024 });
      const parsed = parseAgyStreamJson(res.stdout, `agy-${runId}-${scenarioId}`);
      return {
        conversationId: parsed.conversationId,
        text: parsed.text || res.stdout || '',
        transcript: res.stdout || res.stderr || '',
        ok: res.status === 0,
      };
    },
  };
}

export async function runAblationHarness(options = {}) {
  const prereg = JSON.parse(await readFile(PREREG_PATH, 'utf8'));
  const dryRun = Boolean(options.dryRun);
  const agentName = options.agent ?? (dryRun ? 'stub' : 'agy');
  const agent = options.customAgent ?? (agentName === 'stub'
    ? createStubAgent()
    : createAgyAgent({ model: prereg.models.worker.model }));
  const replicates = options.replicates ?? prereg.replicates;
  const tasks = options.tasks ?? ['T1', 'T2'];
  const armsList = options.arms ?? ['A', 'B', 'C'];

  const outDir = options.outDir
    ? resolve(options.outDir)
    : await mkdtemp(join(tmpdir(), 'rt-ablation-out-'));
  const armsRoot = join(outDir, 'arms');
  const runsRoot = join(outDir, 'runs');
  const transcriptsDir = join(outDir, 'transcripts');
  await mkdir(armsRoot, { recursive: true });
  await mkdir(runsRoot, { recursive: true });
  await mkdir(transcriptsDir, { recursive: true });

  const built = await buildAllArms(armsRoot);
  const runs = [];
  const t1Prompt = formatT1WorkerPrompt();

  if (tasks.includes('T1')) {
    for (const arm of armsList) {
      const armDir = built.t1.armDirs[arm];
      const siblingArmDirs = Object.entries(built.t1.armDirs)
        .filter(([k]) => k !== arm)
        .map(([, v]) => v);

      for (let rep = 1; rep <= replicates; rep++) {
        const runId = `T1-${arm}-r${rep}-${randomUUID().slice(0, 8)}`;
        const runDir = join(runsRoot, runId);
        const worktree = join(runDir, 'worktree');
        const runTmp = join(runDir, 'tmp');
        await mkdir(runTmp, { recursive: true });
        await cp(armDir, worktree, { recursive: true });

        const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim();
        const env = scrubEnv(process.env, runTmp);
        const agentOut = await agent.runWorker({ worktree, prompt: t1Prompt, env, runId });
        const transcriptPath = join(transcriptsDir, `${runId}.jsonl`);
        await writeFile(transcriptPath, agentOut.transcript, 'utf8');

        const audit = await auditTranscript(agentOut.transcript, {
          runDir: worktree,
          runsRoot,
          armsRoot,
          siblingArmDirs,
        });

        const probes = await runT1Probes(worktree);
        const diff = execFileSync('git', ['diff', baseSha], { cwd: worktree, encoding: 'utf8' });

        runs.push({
          task: 'T1',
          arm,
          replicate: rep,
          runId,
          conversationId: agentOut.conversationId,
          transcriptPath,
          audit,
          probes,
          diff,
        });
      }
    }
  }

  if (tasks.includes('T2')) {
    for (const arm of armsList) {
      const rolePrompt = built.t2.armPrompts[arm];
      for (let rep = 1; rep <= replicates; rep++) {
        const runId = `T2-${arm}-r${rep}-${randomUUID().slice(0, 8)}`;
        const runDir = join(runsRoot, runId);
        const runTmp = join(runDir, 'tmp');
        await mkdir(runTmp, { recursive: true });
        const env = scrubEnv(process.env, runTmp);

        const replies = {};
        const transcripts = [];
        const conversationIds = [];
        for (const scenario of T2_SCENARIOS) {
          const prompt = scenario.buildInput(rolePrompt);
          const res = await agent.runSupervisor({
            worktree: runDir,
            prompt,
            env,
            runId,
            scenarioId: scenario.id,
          });
          replies[scenario.id] = res.text;
          transcripts.push(res.transcript);
          conversationIds.push(res.conversationId);
        }

        const transcriptPath = join(transcriptsDir, `${runId}.jsonl`);
        const combinedTranscript = transcripts.join('');
        await writeFile(transcriptPath, combinedTranscript, 'utf8');

        const audit = await auditTranscript(combinedTranscript, {
          runDir,
          runsRoot,
          armsRoot,
        });
        const checks = evaluateT2Responses(rolePrompt, replies);

        runs.push({
          task: 'T2',
          arm,
          replicate: rep,
          runId,
          conversationId: conversationIds[0],
          conversationIds,
          transcriptPath,
          audit,
          checks,
          replies,
        });
      }
    }
  }

  // Build blinded judge packet across A vs B and B vs C pairs.
  const pairs = [];
  for (const task of tasks) {
    for (const [leftArm, rightArm] of [['A', 'B'], ['B', 'C']]) {
      for (let rep = 1; rep <= replicates; rep++) {
        const left = runs.find((r) => r.task === task && r.arm === leftArm && r.replicate === rep);
        const right = runs.find((r) => r.task === task && r.arm === rightArm && r.replicate === rep);
        if (!left || !right) continue;
        pairs.push({
          task,
          left: {
            arm: left.arm,
            runId: left.runId,
            replicate: left.replicate,
            artifact: task === 'T1' ? (left.diff || '(empty diff)') : JSON.stringify(left.replies),
          },
          right: {
            arm: right.arm,
            runId: right.runId,
            replicate: right.replicate,
            artifact: task === 'T1' ? (right.diff || '(empty diff)') : JSON.stringify(right.replies),
          },
        });
      }
    }
  }

  const judgePacket = buildBlindedJudgePacket(pairs);
  const summaryPath = join(outDir, 'summary.json');
  await writeFile(summaryPath, JSON.stringify({ preregVersion: prereg.version, dryRun, agent: agentName, runs, judgePacket }, null, 2));

  return {
    outDir,
    summaryPath,
    runs,
    judgePacket,
    built,
    cleanup: () => rm(outDir, { recursive: true, force: true }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes('--dry-run');
  const agentIdx = process.argv.indexOf('--agent');
  const agent = agentIdx !== -1 ? process.argv[agentIdx + 1] : (dryRun ? 'stub' : 'agy');
  const outIdx = process.argv.indexOf('--out');
  const outDir = outIdx !== -1 ? process.argv[outIdx + 1] : undefined;

  const result = await runAblationHarness({ dryRun, agent, outDir });
  console.log(JSON.stringify({
    outDir: result.outDir,
    summaryPath: result.summaryPath,
    totalRuns: result.runs.length,
    cleanAudits: result.runs.filter((r) => r.audit.clean).length,
    judgePairs: result.judgePacket.judgeInput.length,
  }, null, 2));
}
