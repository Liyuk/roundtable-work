import { existsSync } from 'node:fs';
import { readdir, readFile, access } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { findDeadRefs } from './check-doc-refs.mjs';

const root = resolve(import.meta.dirname, '..');
const skillDir = join(root, '.agents', 'skills', 'roundtable-work');
const ignored = new Set(['.git', 'node_modules', '.roundtable', '.solosteward', '.claude']);
const errors = [];
let count = 0;

async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (entry.isFile() && entry.name.endsWith('.md')) await checkFile(path);
  }
}

async function checkFile(path) {
  count++;
  const content = await readFile(path, 'utf8');
  const inSkill = path.startsWith(skillDir + sep);
  const where = relative(root, path);
  for (const match of content.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1].split('#')[0];
    if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
    const resolved = resolve(dirname(path), decodeURIComponent(target));
    try { await access(resolved); }
    catch { errors.push(`${where}: missing ${target}`); continue; }
    // The skill is copied into other workspaces, so it must not link outside itself.
    if (inSkill && !resolved.startsWith(skillDir + sep)) errors.push(`${where}: skill links outside its directory: ${target}`);
  }
  for (const { line, path: ref } of findDeadRefs(content, (p) => existsSync(join(root, p)))) {
    errors.push(`${where}:${line} names ${ref}, which does not exist; delete the sentence or fix the path`);
  }
}

await walk(root);
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
else console.log(`Checked ${count} Markdown files: local links resolve and the skill is self-contained.`);
