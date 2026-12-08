/** One supervisor, every registered project, a handful of lanes. */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { createHarness } from './harness.ts';
import { runLaneCycle, displayStage, type LaneCycleDeps } from './lanes.ts';
import { loadProjectConfig } from './project-config.ts';
import {
  appendProjectLog,
  dataRoot,
  loadRegistry,
  loadState,
  projectDir,
  readPendingPin,
  saveState,
  type ProjectRecord,
  type ProjectState,
} from './registry.ts';
import { settleAsks } from './ask.ts';
import { splitOpenRequirements } from './split.ts';
import { openSupervisorSession } from './supervisor-session.ts';
import { oneLine } from './redact.ts';
import {
  activateInstalledPin,
  candidateInstallDir,
  defaultReleasesRoot,
  extractPinFromGitArchive,
  pinInstallIsCurrent,
  releasesRootForEntry,
  resetSupervisedStarts,
  resolvePinnedSha,
  runPinRollback,
  recordSupervisedStart,
  supervisedStartLimitExceeded,
  UPGRADE_RESTART_EXIT,
  type UpgradeForge,
} from './upgrade.ts';
import type { ProcessSpawn } from './types.ts';

export function formatProjectStatus(record: Pick<ProjectRecord, 'owner' | 'repo'>, state: ProjectState): string {
  const lines = [`${record.owner}/${record.repo}`];
  for (const lane of state.lanes) {
    if (lane.issue == null) {
      lines.push(`lane ${lane.id}  idle`);
      continue;
    }
    lines.push([
      `lane ${lane.id}`,
      `#${lane.issue}`,
      lane.title || '(untitled)',
      displayStage(lane),
      lane.startedAt ?? '',
      lane.lastLog,
    ].join('  '));
  }
  if (state.pauseReason) lines.push(`pause  ${state.pauseReason}`);
  return `${lines.join('\n')}\n`;
}

export async function formatRegistryStatus(home: string): Promise<string> {
  const registry = await loadRegistry(home);
  if (!registry.projects.length) return 'projects: none\n';
  const blocks: string[] = [];
  for (const project of registry.projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);
    blocks.push(formatProjectStatus(project, state).trimEnd());
  }
  return `${blocks.join('\n')}\n`;
}

export async function runProjectCycle(deps: LaneCycleDeps & { checkout: string }): Promise<{ restart: boolean }> {
  const prior = deps.beforeClaim;
  const session = deps.session ?? (deps.home ? openSupervisorSession(deps.home, { now: deps.now }) : undefined);
  const splitter = createHarness({
    role: deps.config.roles.splitter.harness ? deps.config.roles.splitter : deps.config.roles.implementer,
    spawn: deps.spawn,
    sensitivePaths: deps.config.sensitivePaths,
    env: deps.env,
  });
  return runLaneCycle({
    ...deps,
    session,
    beforeClaim: async () => {
      await splitOpenRequirements({
        config: deps.config,
        forge: deps.forge,
        harness: splitter,
        worktree: deps.checkout,
        session,
        slug: deps.slug,
        mirrorLabels: deps.mirrorLabels,
      });
      await settleAsks(deps.forge, deps.now?.() ?? Date.now(), {
        session,
        slug: deps.slug,
        mirrorLabels: deps.mirrorLabels,
      });
      if (prior) await prior();
    },
  });
}

export type SuperviseDeps = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: ProcessSpawn;
  entryPath?: string;
  releasesRoot?: string;
  once?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  installPin?: (checkout: string, sha: string) => Promise<void>;
  upgradeForge?: UpgradeForge;
  onRollback?: (pending: { sha: string; slug: string; issue: number } | null) => Promise<void>;
};

export async function supervise(deps: SuperviseDeps = {}): Promise<number> {
  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const startsAt = join(dataRoot(home), 'supervisor-starts');
  if (env.ROUNDTABLE_SUPERVISOR === 'launchd') {
    const starts = await recordSupervisedStart(startsAt);
    if (supervisedStartLimitExceeded(starts)) {
      return rollbackPending(deps, home, startsAt);
    }
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  for (;;) {
    const projects = await listProjects(home);
    let restart = false;
    for (const project of projects) {
      try {
        const outcome = await cycleProject(project, home, deps);
        if (outcome.restart) restart = true;
      } catch (err) {
        const line = oneLine(err instanceof Error ? err.message : String(err));
        await appendProjectLog(home, project.slug, line);
      }
    }
    if (restart) return UPGRADE_RESTART_EXIT;
    if (deps.once) return 0;
    const wait = projects.length ? 300_000 : 300_000;
    await sleep(wait);
  }
}

async function listProjects(home: string): Promise<ProjectRecord[]> {
  return (await loadRegistry(home)).projects;
}

function requireSpawn(spawn: ProcessSpawn | undefined): ProcessSpawn {
  if (!spawn) throw new Error('supervise requires spawn');
  return spawn;
}

async function cycleProject(project: ProjectRecord, home: string, deps: SuperviseDeps): Promise<{ restart: boolean }> {
  const spawn = requireSpawn(deps.spawn);
  const config = await loadProjectConfig(project.checkout);
  const { createLaneServices } = await import('./lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'), deps.env);
  const state = await loadState(home, project.slug, config);
  const log = async (line: string) => { await appendProjectLog(home, project.slug, line); };
  return runProjectCycle({
    config,
    forge: services.forge,
    git: services.git,
    spawn,
    state,
    save: () => saveState(home, project.slug, state),
    now: deps.now,
    log: (line) => { void log(line); },
    home,
    slug: project.slug,
    checkout: project.checkout,
    env: deps.env,
    installPin: async (sha) => {
      if (deps.installPin) {
        await deps.installPin(project.checkout, sha);
        return;
      }
      const releasesRoot = deps.releasesRoot ?? (deps.entryPath ? releasesRootForEntry(deps.entryPath) : defaultReleasesRoot(project.checkout));
      if (await pinInstallIsCurrent(releasesRoot, sha)) return;
      const dest = candidateInstallDir(releasesRoot, sha);
      await extractPinFromGitArchive(project.checkout, sha, dest, spawn);
      await activateInstalledPin(releasesRoot, sha);
    },
  });
}

async function rollbackPending(deps: SuperviseDeps, home: string, startsAt: string): Promise<number> {
  const pending = await readPendingPin(home);
  const entryPath = deps.entryPath ?? '';
  const releasesRoot = deps.releasesRoot ?? (entryPath ? releasesRootForEntry(entryPath) : '');
  if (releasesRoot && deps.upgradeForge && entryPath) {
    const failedSha = await resolvePinnedSha(entryPath, releasesRoot);
    await runPinRollback({
      workspace: startsAt,
      releasesRoot,
      failedSha,
      forge: deps.upgradeForge,
    });
  }
  if (deps.onRollback) await deps.onRollback(pending);
  else if (pending) await labelBlocked(home, pending);
  await resetSupervisedStarts(startsAt);
  return UPGRADE_RESTART_EXIT;
}

async function labelBlocked(home: string, pending: { slug: string; issue: number }): Promise<void> {
  const registry = await loadRegistry(home);
  const project = registry.projects.find((row) => row.slug === pending.slug);
  if (!project) return;
  const { createLaneServices } = await import('./lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'));
  await services.forge.addLabels(pending.issue, ['rt:blocked']);
  await services.forge.comment(pending.issue, '<!-- rt:note -->\nThe new pin failed to start and was rolled back.\n');
}

export { UPGRADE_RESTART_EXIT };
