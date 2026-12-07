import type { RoleName, Settings } from './pipeline.ts';

export type RoleStatus = 'ok' | 'timeout' | 'error' | 'budget';

export type Verdict = 'pass' | 'reject' | 'block' | null;

export interface RoleUsage {
  input: number;
  output: number;
  parseOk: boolean;
}

export interface RoleResult {
  runId: string;
  status: RoleStatus;
  verdict: Verdict;
  head: string | null;
  artifacts: string[];
  evidence: string[];
  usage: RoleUsage | null;
}

export interface RoleRequest {
  role: RoleName;
  prompt: string;
  worktree: string;
  timeoutMs: number;
  maxTurns: number;
  write: boolean;
}

export interface AdapterNativeRunner {
  run(request: RoleRequest): Promise<RoleResult>;
}

export interface HarnessAdapter {
  run(request: RoleRequest): Promise<RoleResult>;
}

export interface SpawnHandle {
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  stdout?: { on(event: 'data', listener: (chunk: Buffer) => void): void };
  stderr?: { on(event: 'data', listener: (chunk: Buffer) => void): void };
  kill(signal?: NodeJS.Signals): void;
}

export type ProcessSpawn = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv },
) => SpawnHandle;

export interface CreateAdapterDeps {
  settings: Settings;
  native: AdapterNativeRunner;
  spawn: ProcessSpawn;
  grokCommand?: string;
  parentEnv?: NodeJS.ProcessEnv;
}