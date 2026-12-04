import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Durable map from the runtime sessionId to the harness thread id, one file per harness: <dir>/<harness>.json.
// A write goes to a temp file, then renames over the target, so a reader never sees a half-written file.
export function createSessionStore(dir) {
  const fileOf = (harness) => join(dir, `${harness}.json`);
  const load = async (harness) => {
    try { return JSON.parse(await readFile(fileOf(harness), 'utf8')); } catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
  };
  return {
    async get(harness, sessionId) {
      const threadId = (await load(harness))[sessionId];
      return typeof threadId === 'string' ? threadId : null;
    },
    async set(harness, sessionId, threadId) {
      const map = await load(harness);
      map[sessionId] = threadId;
      await mkdir(dir, { recursive: true });
      const tmp = `${fileOf(harness)}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(map, null, 2));
      await rename(tmp, fileOf(harness));
    },
  };
}
