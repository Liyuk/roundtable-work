import { access, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, join, relative, resolve } from 'node:path';

import { poll, type PollHook } from './intake.ts';

export const CONFIG_REFUSAL = 78;

export type RoleName = 'implementer' | 'reviewer' | 'fixer';

export interface RoleRow {
  mode: 'dispatch' | 'native';
  harness?: string;
  model?: string;
}

export interface Settings {
  version: number;
  e2e: { command: string; timeoutMs: number; checkName: string };
  roles: Record<RoleName, RoleRow>;
  limits: {
    usageCap: number;
    acceptanceRounds: number;
    reviewTimeoutMs: number;
    localCheckMs: number;
    pollMs: number;
    cycleDeadlineMs: number;
    maxTurns: number;
    usagePausePercent: number;
  };
  merge: { autoPaths: string[]; testGlobs: string[]; safetyPaths: string[] };
  upgrade: { follow: boolean };
}

export interface NativeRunner {
  run(request: unknown): Promise<unknown>;
}

export interface DoctorDeps {
  workspace: string;
  entryPath: string;
  settings: Settings;
  native?: NativeRunner | null;
  pathEntries?: string[];
  realpathFn?: (p: string) => Promise<string>;
}

export type RunContext = DoctorDeps & PollHook;

export class ConfigRefusal extends Error {
  readonly code = CONFIG_REFUSAL;
  constructor(message: string) {
    super(message);
    this.name = 'ConfigRefusal';
  }
}

function refuse(message: string): never {
  throw new ConfigRefusal(message);
}

const ROLE_NAMES: RoleName[] = ['implementer', 'reviewer', 'fixer'];

export async function loadSettings(workspace: string): Promise<Settings> {
  const file = join(workspace, '.roundtable', 'settings.json');
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    refuse('missing .roundtable/settings.json');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('invalid .roundtable/settings.json');
  }
  return parsed as Settings;
}

function pathInside(child: string, root: string): boolean {
  const c = resolve(child);
  const r = resolve(root);
  if (c === r) return true;
  const rel = relative(r, c);
  return rel !== '' && !rel.startsWith('..') && !rel.includes('..');
}

async function executableOnPath(name: string, dirs: string[]): Promise<boolean> {
  for (const dir of dirs) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      await access(file, constants.X_OK);
      return true;
    } catch {
      /* try next PATH entry */
    }
  }
  return false;
}

function splitPath(pathEnv: string | undefined): string[] {
  if (!pathEnv) return [];
  return pathEnv.split(delimiter).filter(Boolean);
}

export async function doctor(deps: DoctorDeps): Promise<void> {
  const { settings, workspace, entryPath } = deps;
  const realpathFn = deps.realpathFn ?? realpath;

  if (!settings.e2e.command?.trim()) refuse('empty end-to-end command');
  if (!settings.e2e.checkName?.trim()) refuse('empty end-to-end check name');

  const limits = settings.limits;
  if (limits.usageCap == null || Number.isNaN(Number(limits.usageCap))) {
    refuse('missing usage cap');
  }
  if (limits.acceptanceRounds < 1) refuse('acceptanceRounds below 1');
  if (limits.maxTurns < 1) refuse('maxTurns below 1');
  const pause = limits.usagePausePercent;
  if (pause < 1 || pause > 99) refuse('usagePausePercent outside 1–99');

  const pathDirs = deps.pathEntries ?? splitPath(process.env.PATH);

  for (const role of ROLE_NAMES) {
    const row = settings.roles[role];
    if (!row) refuse(`missing role ${role}`);
    if (row.mode === 'dispatch') {
      if (!row.model?.trim()) refuse(`empty model for dispatch role ${role}`);
      if (row.harness === 'grok') {
        const ok = await executableOnPath('grok', pathDirs);
        if (!ok) refuse('missing grok binary for dispatch role');
      }
    } else if (row.mode === 'native') {
      if (!deps.native) refuse('missing native runner for native role');
    }
  }

  let resolvedEntry: string;
  try {
    resolvedEntry = await realpathFn(entryPath);
  } catch {
    refuse('unresolvable entry path');
  }
  let resolvedWorkspace: string;
  try {
    resolvedWorkspace = await realpathFn(workspace);
  } catch {
    refuse('unresolvable workspace');
  }
  if (pathInside(resolvedEntry, resolvedWorkspace)) {
    refuse('resolved entry inside project checkout');
  }
}

export async function runLoop(ctx: RunContext): Promise<number> {
  try {
    await doctor(ctx);
  } catch (err) {
    if (err instanceof ConfigRefusal) return CONFIG_REFUSAL;
    throw err;
  }
  await poll(ctx);
  return 0;
}