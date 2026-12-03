import { appendFile, writeFile } from 'node:fs/promises';
import { assertSafeId, createConfinement } from './paths.mjs';
import { buildFreshSeed, contextResetEvent, handoffToMarkdown, shouldReset } from './context-reset.mjs';

// Thin fs layer over the pure context-reset helpers. It never restarts a session.

/** Write the handoff Markdown to state/handoff/<issue>.md; returns the file and the bytes written. */
export async function writeHandoffArtifact(workRoot, issue, handoff) {
  const confinement = await createConfinement(workRoot);
  const text = handoffToMarkdown(handoff);
  const path = `state/handoff/${assertSafeId(issue)}.md`;
  await confinement.withParent(path, (dir, base) => writeFile(`${dir}/${base}`, text), { create: true });
  return { file: await confinement.resolve(path), bytes: Buffer.byteLength(text) };
}

/** Append one context_reset event as a JSON line to state/context-resets/<issue>.jsonl. */
export async function appendContextReset(workRoot, issue, event) {
  const confinement = await createConfinement(workRoot);
  const path = `state/context-resets/${assertSafeId(issue)}.jsonl`;
  await confinement.withParent(path, (dir, base) => appendFile(`${dir}/${base}`, `${JSON.stringify(event)}\n`), { create: true });
}

/** Single entry point. Below threshold it writes nothing; above it persists the handoff and event, then returns the fresh seed. */
export async function maybeResetSession(workRoot, issue, { turns, contextTokens, config, handoff, priorTurns, basePrompt = '' }) {
  const decision = shouldReset({ turns, contextTokens }, config);
  if (!decision.reset) return { reset: false };
  const { bytes: handoffBytes } = await writeHandoffArtifact(workRoot, issue, handoff);
  await appendContextReset(workRoot, issue, contextResetEvent({ reason: decision.reason, priorTurns, handoffBytes }));
  return { reset: true, reason: decision.reason, handoffBytes, seed: buildFreshSeed({ basePrompt, handoff }) };
}
