import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PREREG_PATH = join(import.meta.dirname, 'prereg.json');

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

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const resultsPath = process.argv[2];
  if (!resultsPath) {
    console.error('Usage: node scripts/prose-ablation/prune.mjs <scores.json>');
    process.exit(1);
  }
  const prereg = JSON.parse(await readFile(PREREG_PATH, 'utf8'));
  const scores = JSON.parse(await readFile(resultsPath, 'utf8'));
  console.log(JSON.stringify(selectArmByPruneRule(scores, prereg.pruneRule), null, 2));
}
