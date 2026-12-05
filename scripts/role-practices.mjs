#!/usr/bin/env node
// role-practices.mjs <role> [worktree]: prints one line per practice for the role:
//   <id> TAB <required|optional> TAB <upstream|fallback|skipped> TAB <path or reason>
// Resolution per practice: a verified pinned upstream skill in the worktree's standard skill directories, else the
// in-repo fallback from the manifest. Optional practices print nothing unless verified. Unknown role exits 2.
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkSkill, locate, loadManifest, MANIFEST } from './skill-deps.mjs';

const root = resolve(import.meta.dirname, '..');
const SHOW = 'show-me-your-work';
// Role-to-practice map from issue #556. Ids not in the manifest are optional and stay silent until a verified skill exists.
export const ROLE_PRACTICES = {
  chief: ['architect', 'correct'],
  researcher: ['figure-it-out'],
  developer: ['tdd', 'implement', 'sequence-verifiable-units', 'prove-it-works', 'docs'],
  fixer: ['diagnosing-bugs', 'attack-the-premise'],
  reviewer: ['blast-radius', 'code-review'],
  verifier: ['prove-it-works'],
  security: ['formal-verification'],
};

// Parallel acceptance (several verifiers, arena-style review) is opt-in only.
export const parallelAcceptanceEnabled = (env = process.env) => env.RT_PARALLEL_ACCEPTANCE === '1';

// steps: ids, or { id, cursorOnly: true } for a Cursor-only step that is skipped (one line) when it cannot be loaded.
export async function resolvePractices(role, { manifest, worktree, steps = [...(ROLE_PRACTICES[role] ?? []), SHOW] }) {
  if (!ROLE_PRACTICES[role]) throw new RangeError(`unknown role: ${role}`);
  const byId = new Map(manifest.skills.map((s) => [s.id, s]));
  const lines = [];
  for (const step of steps) {
    const { id, cursorOnly = false } = typeof step === 'string' ? { id: step } : step;
    const entry = byId.get(id);
    const requirement = entry?.requirement ?? 'optional';
    if (entry && await checkSkill(entry, worktree).then((r) => r.status === 'verified')) {
      lines.push({ id, requirement, kind: 'upstream', where: join(await locate(worktree, id), 'SKILL.md') });
    } else if (cursorOnly) {
      lines.push({ id, requirement, kind: 'skipped', where: 'Cursor-only step cannot be loaded here' });
    } else if (entry?.requirement === 'required') {
      lines.push({ id, requirement, kind: 'fallback', where: join(root, entry.fallbackFile) });
    }
  }
  return lines;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [role, worktree = process.cwd()] = process.argv.slice(2);
  const manifest = await loadManifest(MANIFEST);
  try {
    const lines = await resolvePractices(role, { manifest, worktree: resolve(worktree) });
    process.stdout.write(lines.map((l) => `${l.id}\t${l.requirement}\t${l.kind}\t${l.where}\n`).join(''));
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    process.stderr.write(`role-practices: ${e.message}\n`);
    process.exitCode = 2;
  }
}
