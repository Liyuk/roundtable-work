import type { RoleName } from './pipeline.ts';

export type HarnessBuildInput = {
  prompt: string;
  promptFile: string;
  systemPromptFile: string;
  cwd: string;
  model: string;
  maxTurns: number;
  role: RoleName;
  safetyPaths: string[];
  rolePrompt: string;
};

export type HarnessRow = {
  command: string;
  buildArgs: (input: HarnessBuildInput) => string[];
};

function buildGrokArgs(input: HarnessBuildInput): string[] {
  const args = [
    '--prompt-file', input.promptFile,
    '--system-prompt-file', input.systemPromptFile,
    '--cwd', input.cwd,
    '--output-format', 'json',
    '-m', input.model,
    '--max-turns', String(input.maxTurns),
    '--no-memory',
  ];

  if (input.role === 'reviewer') {
    args.push('--permission-mode', 'auto', '--sandbox', 'enabled');
  } else {
    // Headless grok cannot approve shell commands, so writers bypass the prompt.
    // Deny rules still apply under bypassPermissions.
    args.push('--permission-mode', 'bypassPermissions');
    for (const p of input.safetyPaths) args.push('--deny', p);
  }

  return args;
}

export const HARNESS_ROWS: Record<string, HarnessRow> = {
  grok: {
    command: 'grok',
    buildArgs: buildGrokArgs,
  },
  codex: {
    command: 'codex',
    buildArgs: (input) => [
      'exec',
      '--json',
      '-m', input.model,
      '-C', input.cwd,
      '-s', input.role === 'reviewer' ? 'read-only' : 'workspace-write',
      '--', `${input.rolePrompt}\n\n${input.prompt}`,
    ],
  },
  'claude-code': {
    command: 'claude',
    buildArgs: (input) => [
      '-p', input.prompt,
      '--append-system-prompt', input.rolePrompt,
      '--output-format', 'json',
      '--model', input.model,
      '--max-turns', String(input.maxTurns),
      '--permission-mode', input.role === 'reviewer' ? 'plan' : 'bypassPermissions',
    ],
  },
  pi: {
    command: 'pi',
    buildArgs: (input) => [
      '--no-session',
      '--model', input.model,
      '-p', `${input.rolePrompt}\n\n${input.prompt}`,
    ],
  },
};
