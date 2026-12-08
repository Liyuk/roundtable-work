/** Global project registry and per-project runtime data. Nothing here is written into a repo. */
import { access, mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_LANES, type ProjectConfig } from './project-config.ts';
import type { UsageProbe } from './harness.ts';

export type ProjectRecord = {
  slug: string;
  owner: string;
  repo: string;
  checkout: string;
  addedAt: string;
};

export type RegistryFile = { projects: ProjectRecord[] };

export type TokenUse = {
  step: string;
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  total: number;
};

export type LaneState = {
  id: string;
  issue: number | null;
  title: string;
  stage: string;
  fixRound: number;
  failedRounds: number;
  startedAt: string | null;
  lastLog: string;
  alive: boolean;
  pr: number | null;
  head: string | null;
  reviewedHead: string | null;
  writerRunId: string | null;
  reviewRunId: string | null;
  tokens: TokenUse[];
};

export type ProjectState = {
  lanes: LaneState[];
  pauseUntil: string | null;
  pauseReason: string | null;
  pendingPin: string | null;
  pendingPinIssue: number | null;
  usageCheckedAt: string | null;
  usageCache: UsageProbe | null;
};

export type PendingPin = {
  sha: string;
  slug: string;
  issue: number;
};

export function dataRoot(home: string): string {
  return join(home, '.roundtable');
}

export function registryPath(home: string): string {
  return join(dataRoot(home), 'registry.json');
}

export function projectDir(home: string, slug: string): string {
  return join(dataRoot(home), 'projects', slug);
}

export function pendingPinPath(home: string): string {
  return join(dataRoot(home), 'pending-pin.json');
}

export function slugFor(owner: string, repo: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${clean(owner)}__${clean(repo)}`;
}

/** Parse an origin URL into owner and repo. Filesystem paths are refused. */
export function slugFromRemote(url: string): { owner: string; repo: string } | null {
  const trimmed = url.trim().replace(/\.git$/, '');
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('.')) return null;
  const scp = trimmed.match(/:([^/:]+)\/([^/]+)$/);
  if (scp) return { owner: scp[1], repo: scp[2] };
  const parts = trimmed.split(/[/:]/).filter(Boolean);
  if (parts.length < 2) return null;
  const repo = parts[parts.length - 1];
  const owner = parts[parts.length - 2];
  if (!owner || !repo || owner.includes('@')) return null;
  return { owner, repo };
}

export function emptyLane(id: string): LaneState {
  return {
    id,
    issue: null,
    title: '',
    stage: 'idle',
    fixRound: 0,
    failedRounds: 0,
    startedAt: null,
    lastLog: '',
    alive: false,
    pr: null,
    head: null,
    reviewedHead: null,
    writerRunId: null,
    reviewRunId: null,
    tokens: [],
  };
}

export function emptyState(lanes = DEFAULT_LANES): ProjectState {
  return {
    lanes: Array.from({ length: lanes }, (_, i) => emptyLane(String(i + 1))),
    pauseUntil: null,
    pauseReason: null,
    pendingPin: null,
    pendingPinIssue: null,
    usageCheckedAt: null,
    usageCache: null,
  };
}

export function resizeLanes(state: ProjectState, lanes: number): ProjectState {
  const next = state.lanes.slice(0, lanes);
  while (next.length < lanes) next.push(emptyLane(String(next.length + 1)));
  return { ...state, lanes: next };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function loadRegistry(home: string): Promise<RegistryFile> {
  try {
    const parsed = JSON.parse(await readFile(registryPath(home), 'utf8')) as RegistryFile;
    if (!parsed || !Array.isArray(parsed.projects)) return { projects: [] };
    return parsed;
  } catch {
    return { projects: [] };
  }
}

export async function saveRegistry(home: string, registry: RegistryFile): Promise<void> {
  const path = registryPath(home);
  await mkdir(dataRoot(home), { recursive: true });
  await writeFile(path, `${JSON.stringify(registry, null, 2)}\n`);
}

export async function addProject(home: string, record: Omit<ProjectRecord, 'addedAt'> & { addedAt?: string }): Promise<ProjectRecord> {
  const registry = await loadRegistry(home);
  const existing = registry.projects.find((row) => row.slug === record.slug);
  const saved: ProjectRecord = {
    slug: record.slug,
    owner: record.owner,
    repo: record.repo,
    checkout: record.checkout,
    addedAt: existing?.addedAt ?? record.addedAt ?? new Date().toISOString(),
  };
  if (existing) {
    existing.checkout = saved.checkout;
    existing.owner = saved.owner;
    existing.repo = saved.repo;
  } else {
    registry.projects.push(saved);
  }
  await saveRegistry(home, registry);
  await mkdir(join(projectDir(home, saved.slug), 'logs'), { recursive: true });
  await mkdir(join(projectDir(home, saved.slug), 'worktrees'), { recursive: true });
  await mkdir(join(projectDir(home, saved.slug), 'lanes'), { recursive: true });
  return saved;
}

export async function loadState(home: string, slug: string, config?: ProjectConfig): Promise<ProjectState> {
  const path = join(projectDir(home, slug), 'state.json');
  const lanes = config?.lanes ?? DEFAULT_LANES;
  if (!(await exists(path))) return emptyState(lanes);
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as ProjectState;
    if (!parsed || !Array.isArray(parsed.lanes)) return emptyState(lanes);
    return resizeLanes({ ...emptyState(lanes), ...parsed, lanes: parsed.lanes }, lanes);
  } catch {
    return emptyState(lanes);
  }
}

export async function saveState(home: string, slug: string, state: ProjectState): Promise<void> {
  const dir = projectDir(home, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

export async function appendProjectLog(home: string, slug: string, line: string): Promise<void> {
  const path = join(projectDir(home, slug), 'logs', 'supervisor.log');
  await mkdir(join(projectDir(home, slug), 'logs'), { recursive: true });
  await appendFile(path, `${line.replace(/\n/g, ' ')}\n`);
}

export async function readPendingPin(home: string): Promise<PendingPin | null> {
  try {
    const parsed = JSON.parse(await readFile(pendingPinPath(home), 'utf8')) as PendingPin;
    if (!parsed?.sha || !parsed.slug || typeof parsed.issue !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function writePendingPin(home: string, pending: PendingPin | null): Promise<void> {
  const path = pendingPinPath(home);
  await mkdir(dataRoot(home), { recursive: true });
  if (!pending) {
    await writeFile(path, '{}\n');
    return;
  }
  await writeFile(path, `${JSON.stringify(pending)}\n`);
}
