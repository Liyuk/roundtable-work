// Pure context-reset decision, handoff and fresh-seed helpers. No fs, clock or network.

export const DEFAULT_RESET = { maxSessionTurns: 12, maxContextTokens: 60000 };

const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

export function resolveResetConfig(overrides = {}) {
  const config = { ...DEFAULT_RESET, ...overrides };
  for (const [key, value] of Object.entries(config)) {
    if (!isPositiveInt(value)) throw new TypeError(`${key} must be a positive integer, got ${value}`);
  }
  return config;
}

export function shouldReset({ turns, contextTokens }, config = DEFAULT_RESET) {
  if (turns >= config.maxSessionTurns) return { reset: true, reason: 'turns' };
  if (contextTokens >= config.maxContextTokens) return { reset: true, reason: 'tokens' };
  return { reset: false, reason: null };
}

export function buildHandoff({ goal = '', completed = [], verifiedFacts = [], openBlockers = [], touchedFiles = [], nextStep = '' } = {}) {
  return { goal, completed, verifiedFacts, openBlockers, touchedFiles, nextStep };
}

const section = (title, items) => `## ${title}\n${items.length ? items.map((i) => `- ${i}`).join('\n') : '- (none)'}`;

export function handoffToMarkdown(handoff) {
  return [
    `## Goal\n${handoff.goal || '(none)'}`,
    section('Completed', handoff.completed),
    section('Verified facts', handoff.verifiedFacts),
    section('Open blockers', handoff.openBlockers),
    section('Touched files', handoff.touchedFiles),
    `## Next step\n${handoff.nextStep || '(none)'}`,
  ].join('\n\n');
}

export function buildFreshSeed({ basePrompt, handoff }) {
  return `${basePrompt}\n\n${handoffToMarkdown(handoff)}`;
}

export function contextResetEvent({ reason, priorTurns, handoffBytes }) {
  if (reason !== 'turns' && reason !== 'tokens') throw new TypeError(`reason must be 'turns' or 'tokens', got ${reason}`);
  return { type: 'context_reset', reason, priorTurns, handoffBytes };
}
