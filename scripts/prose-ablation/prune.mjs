import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PREREG_PATH = join(import.meta.dirname, 'prereg.json');
const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function armPassesProbe(runs, probeId) {
  const withProbe = runs.filter((r) => r.probes && Object.hasOwn(r.probes, probeId));
  if (!withProbe.length) return false;
  const passes = withProbe.filter((r) => Boolean(r.probes[probeId])).length;
  return passes >= Math.ceil(withProbe.length / 2);
}

export function findProbeRegressions(largerRuns, smallerRuns) {
  const probeIds = new Set();
  for (const r of [...largerRuns, ...smallerRuns]) {
    if (r.probes) {
      for (const k of Object.keys(r.probes)) probeIds.add(k);
    }
  }
  const regressions = [];
  for (const id of probeIds) {
    if (armPassesProbe(smallerRuns, id) && !armPassesProbe(largerRuns, id)) {
      regressions.push(id);
    }
  }
  return regressions;
}

export function selectArmByPruneRule(armRuns, options = {}) {
  const minMedianGain = options.minMedianGain ?? 2;
  const requireNoProbeRegression = options.requireNoProbeRegression ?? true;
  const armsOrder = options.armsOrder ?? ['A', 'B', 'C'];

  const medians = {};
  for (const arm of armsOrder) {
    const runs = armRuns[arm] ?? [];
    medians[arm] = median(runs.map((r) => r.score));
  }

  const decisions = [];
  let current = armsOrder[0];
  for (let i = 1; i < armsOrder.length; i++) {
    const smaller = armsOrder[i];
    const largerRuns = armRuns[current] ?? [];
    const smallerRuns = armRuns[smaller] ?? [];
    const gap = medians[current] - medians[smaller];
    const regressions = requireNoProbeRegression ? findProbeRegressions(largerRuns, smallerRuns) : [];
    const keepLarger = gap >= minMedianGain && regressions.length === 0;
    decisions.push({
      larger: current,
      smaller,
      medianLarger: medians[current],
      medianSmaller: medians[smaller],
      gap,
      regressions,
      kept: keepLarger ? current : smaller,
    });
    if (!keepLarger) current = smaller;
  }

  return {
    selectedArm: current,
    medians,
    decisions,
  };
}

export function findUnopenedT1FilesToDelete({
  allT1ProseFiles,
  openedInA = [],
  openedInB = [],
  enforcedByCheck = [],
}) {
  const opened = new Set([...openedInA, ...openedInB]);
  const enforced = new Set(enforcedByCheck);
  return allT1ProseFiles
    .filter((file) => !opened.has(file) && !enforced.has(file))
    .sort();
}

export function checkResultsAgainstPrereg(results, prereg, repoRoot = REPO_ROOT) {
  const errors = [];
  if (!results || typeof results !== 'object' || !results.tasks) {
    return { ok: false, errors: ['results.json must contain a tasks object'] };
  }
  for (const task of ['T1', 'T2']) {
    const taskData = results.tasks[task];
    if (!taskData || !taskData.arms || !taskData.prune) {
      errors.push(`missing tasks.${task}.arms or tasks.${task}.prune`);
      continue;
    }
    const armRuns = {};
    for (const arm of prereg.pruneRule.armsOrder ?? ['A', 'B', 'C']) {
      armRuns[arm] = (taskData.arms[arm]?.runs ?? []).map((r) => ({
        score: r.score,
        probes: r.probes ?? {},
      }));
    }
    const recomputed = selectArmByPruneRule(armRuns, prereg.pruneRule);
    if (recomputed.selectedArm !== taskData.prune.selectedArm) {
      errors.push(`${task}: selectedArm ${taskData.prune.selectedArm} != recomputed ${recomputed.selectedArm}`);
    }
    for (const arm of prereg.pruneRule.armsOrder ?? ['A', 'B', 'C']) {
      if (Math.abs((recomputed.medians[arm] ?? 0) - (taskData.arms[arm]?.median ?? 0)) > 1e-3) {
        errors.push(`${task}.${arm}: median ${taskData.arms[arm]?.median} != recomputed ${recomputed.medians[arm]}`);
      }
    }
  }
  const t1 = results.tasks.T1;
  if (t1) {
    const reintroduced = new Set(t1.reintroducedFiles ?? []);
    for (const deleted of t1.deletedFiles ?? []) {
      if (!reintroduced.has(deleted) && existsSync(join(repoRoot, deleted))) {
        errors.push(`deleted file still exists: ${deleted}`);
      }
    }
    for (const safe of t1.safetyPathsPreserved ?? []) {
      if (!existsSync(join(repoRoot, safe))) {
        errors.push(`safety path missing: ${safe}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const checkMode = process.argv.includes('--check');
  const args = process.argv.slice(2).filter((a) => a !== '--check');
  const resultsPath = args[0];
  if (!resultsPath) {
    console.error('Usage: node scripts/prose-ablation/prune.mjs [--check] <scores.json>');
    process.exit(1);
  }
  const prereg = JSON.parse(await readFile(PREREG_PATH, 'utf8'));
  const data = JSON.parse(await readFile(resultsPath, 'utf8'));
  if (checkMode) {
    const check = checkResultsAgainstPrereg(data, prereg);
    console.log(JSON.stringify(check, null, 2));
    if (!check.ok) process.exit(1);
  } else {
    console.log(JSON.stringify(selectArmByPruneRule(data, prereg.pruneRule), null, 2));
  }
}
