// Role-injected instructions, assembled at launch time. Each role maps to exactly one prompt file.
import { readFile as fsReadFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { selectDirectoryRules } from './directory-rules.mjs';

const ROLE_FILES = new Map([
  ['chief', new URL('../../.agents/skills/roundtable-work/prompts/roles/chief.md', import.meta.url)],
  ['supervisor', new URL('../prompts/supervisor.md', import.meta.url)],
]);

/** Returns the instruction text for `role`, with matching directory rules appended. Unknown roles throw TypeError. */
export async function assembleRolePrompt(role, { readFile = fsReadFile, ruleFiles = [], referencedPaths = [] } = {}) {
  if (!ROLE_FILES.has(role)) throw new TypeError(`unknown role: ${role}`);
  const prompt = await readFile(fileURLToPath(ROLE_FILES.get(role)), 'utf8');
  const rules = selectDirectoryRules(ruleFiles, referencedPaths);
  return rules.length ? [prompt, ...rules].join('\n\n') : prompt;
}
