import { existsSync, readFileSync } from 'node:fs';
import { writeFile, mkdir } from 'node:fs/promises';
import { cpus, freemem } from 'node:os';
import { join } from 'node:path';
import { ensureProjectRoots } from './project-paths.mjs';
import { runHostChecks } from './host-checks.mjs';

const GIB = 1024 ** 3;
const DEFAULTS = JSON.parse(readFileSync(new URL('../defaults/limits.json', import.meta.url), 'utf8'));

// Half the CPUs, one worker per 2 GiB free, within [1, the repo default cap] (the overlay layer is tighten-only).
export function detectLimits({ cpuCount = cpus().length, freeBytes = freemem() } = {}) {
  const workers = Math.min(Math.floor(cpuCount / 2), Math.floor(freeBytes / (2 * GIB)), DEFAULTS.maxConcurrentWorkers);
  const tests = Math.min(Math.floor(cpuCount / 2), DEFAULTS.testConcurrency);
  return { maxConcurrentWorkers: Math.max(1, workers), testConcurrency: Math.max(1, tests) };
}

// Creates the loop home and the detected limits file (an existing limits file is left byte-for-byte), then runs the host checks.
export async function initLoopHome(paths, detect = detectLimits, hostChecks = runHostChecks) {
  const { written } = await ensureProjectRoots(paths);
  const limitsFile = join(paths.projectConfigDir, 'limits.json');
  if (!existsSync(limitsFile)) {
    await mkdir(paths.projectConfigDir, { recursive: true });
    await writeFile(limitsFile, `${JSON.stringify(detect(), null, 2)}\n`);
    written.push(limitsFile);
  }
  return { written, checks: await hostChecks(paths.stateDir) };
}
