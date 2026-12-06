export const STAGES = Object.freeze({
  LOCAL_CHECKS: 'local_checks',
  CODE_REVIEW: 'code_review',
  RISK_REVIEW: 'risk_review',
});

export const LEGACY_STAGE_ALIASES = Object.freeze({
  gate0: STAGES.LOCAL_CHECKS,
  gate1: STAGES.CODE_REVIEW,
  gate2: STAGES.RISK_REVIEW,
});

const CANONICAL_STAGES = new Set(Object.values(STAGES));

/** Canonical stage for a canonical or legacy (`gate0|gate1|gate2`) name, otherwise null. */
export function resolveStage(name) {
  if (CANONICAL_STAGES.has(name)) return name;
  return Object.hasOwn(LEGACY_STAGE_ALIASES, name) ? LEGACY_STAGE_ALIASES[name] : null;
}

export const POLICY = Object.freeze({
  /** How many cancelled-only CI re-runs one issue may request before a cancelled answer fails closed. */
  MAX_CI_RERUNS: 2,
  /** How many attempts a recorded-approval read gets before the gate holds for a later pass. */
  MAX_APPROVAL_READS: 3,
  /** Minimum trimmed length of a Gate 1 rationale before it counts as substantive. */
  MIN_RATIONALE_LENGTH: 40,
});
