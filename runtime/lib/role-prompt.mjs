// Role-injected instructions, assembled at launch time. Each role maps to exactly one prompt file.
import { readFile as fsReadFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { selectDirectoryRules } from './directory-rules.mjs';
import { recallBlock } from './precedent-recall.mjs';

const ROLE_FILES = new Map([
  ['chief', new URL('../../.agents/skills/roundtable-work/prompts/roles/chief.md', import.meta.url)],
  ['supervisor', new URL('../prompts/supervisor.md', import.meta.url)],
]);

/** Instruction text for `role` with matching directory rules and recalled precedents appended, plus the recalled precedent IDs. Unknown roles throw TypeError. */
export async function assembleRolePromptWithRecall(role, { readFile = fsReadFile, ruleFiles = [], referencedPaths = [], precedents = [], topic, touchedPaths = [] } = {}) {
  if (!ROLE_FILES.has(role)) throw new TypeError(`unknown role: ${role}`);
  const prompt = await readFile(fileURLToPath(ROLE_FILES.get(role)), 'utf8').catch((error) => {
    if (error.code === 'ENOENT' && role === 'chief') return '';
    throw error;
  });
  const rules = selectDirectoryRules(ruleFiles, referencedPaths);
  const text = rules.length ? [prompt, ...rules].join('\n\n') : prompt;
  const { block, recalledIds } = recallBlock(precedents, { topic, touchedPaths });
  return { text: block ? `${text}\n\n${block}` : text, recalledIds };
}

/** Instruction text for `role`; see assembleRolePromptWithRecall for the precedent-aware variant. */
export async function assembleRolePrompt(role, opts = {}) {
  return (await assembleRolePromptWithRecall(role, opts)).text;
}
