// Native subagent adapter for a Claude Code main session. A native role runs as a Claude Code subagent of that session:
// this module builds the subagent spec (role, model family, prompt) for it. It spawns no process and no second product.

// Default model family per role. Family names are strings; no host or account name is hardcoded.
export const DEFAULT_MODEL_FAMILY = Object.freeze({
  chief: 'sonnet',
  researcher: 'sonnet',
  developer: 'haiku',
  fixer: 'haiku',
  reviewer: 'haiku',
  verifier: 'haiku',
  security: 'haiku',
});

/**
 * `row` is the role's resolved settings row. `capability` is what the Claude Code host reports, `{ nativeSubagents: true }`
 * when it can run native subagents; anything else fails closed. Returns `{ role, model, prompt }`.
 */
export function nativeSubagentSpec({ role, row, prompt, capability }) {
  if (row.mode !== 'native') throw new Error(`role "${role}" is dispatch: the Claude Code native adapter launches native roles only`);
  if (capability?.nativeSubagents !== true) throw new Error(`role "${role}" is native but Claude Code reports no native subagent capability`);
  return { role, model: row.model ?? DEFAULT_MODEL_FAMILY[role], prompt };
}
