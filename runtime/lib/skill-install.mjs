import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_REPO_DIR } from './project-paths.mjs';

const SKILL = 'roundtable-work';
// The manifest name is fixed by the skill install contract: `<IN_REPO_DIR>-manifest.json`.
const MANIFEST = `${IN_REPO_DIR}-manifest.json`;
const MANIFEST_REL = join('.claude/skills', SKILL, MANIFEST);

export const SHIPPED = Object.freeze({
  thinDir: fileURLToPath(new URL('../../.agents/skills/roundtable-work/', import.meta.url)),
  agentsDir: fileURLToPath(new URL('../../.agents/skills/roundtable-work/agents/claude/', import.meta.url)),
});

const unique = (list) => [...new Set(list)];

// Directories that do not exist yet, outermost first; uninstall removes them innermost first if they are empty.
function missingDirs(dir) {
  const out = [];
  for (let d = dir; !existsSync(d); d = dirname(d)) out.unshift(d);
  return out;
}

async function readManifest(skillRoot) {
  try {
    return JSON.parse(await readFile(join(skillRoot, MANIFEST_REL), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Copies the thin skill into `<skillRoot>/.claude/skills/roundtable-work` and `<skillRoot>/.agents/skills/roundtable-work`,
 * and with `withAgents` the `rt-*.md` agents into `<skillRoot>/.claude/agents`. Writes nothing else. The manifest lists
 * every file and directory created so far, so uninstall removes exactly those.
 */
export async function installSkill({ skillRoot, withAgents = false, shipped = SHIPPED }) {
  const prev = (await readManifest(skillRoot)) ?? { files: [], dirs: [] };
  const written = [];
  const created = [];
  const put = async (src, dst) => {
    created.push(...missingDirs(dirname(dst)));
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst);
    written.push(dst);
  };
  const thin = (await readdir(shipped.thinDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(shipped.thinDir, join(entry.parentPath, entry.name)));
  for (const base of ['.claude/skills', '.agents/skills']) {
    for (const file of thin) await put(join(shipped.thinDir, file), join(skillRoot, base, SKILL, file));
  }
  if (withAgents && existsSync(shipped.agentsDir)) {
    for (const file of (await readdir(shipped.agentsDir)).filter((name) => /^rt-.*\.md$/.test(name))) {
      await put(join(shipped.agentsDir, file), join(skillRoot, '.claude/agents', file));
    }
  }
  const rel = (path) => relative(skillRoot, path);
  const manifest = {
    version: 1,
    files: unique([...prev.files, ...written.map(rel), MANIFEST_REL]),
    dirs: unique([...prev.dirs, ...created.map(rel)]),
  };
  await writeFile(join(skillRoot, MANIFEST_REL), `${JSON.stringify(manifest, null, 2)}\n`);
  return { written: [...written, join(skillRoot, MANIFEST_REL)], removed: [] };
}

/** Removes exactly the files the install manifest lists, then the empty directories the install created. */
export async function uninstallSkill({ skillRoot }) {
  const manifest = await readManifest(skillRoot);
  if (!manifest) throw new Error(`no roundtable skill install manifest in ${skillRoot}`);
  const removed = [];
  for (const file of manifest.files) {
    const path = join(skillRoot, file);
    if (!existsSync(path)) continue;
    await rm(path);
    removed.push(path);
  }
  for (const dir of [...manifest.dirs].reverse()) {
    await rmdir(join(skillRoot, dir)).catch((err) => { if (!['ENOTEMPTY', 'ENOENT'].includes(err.code)) throw err; });
  }
  return { written: [], removed };
}
