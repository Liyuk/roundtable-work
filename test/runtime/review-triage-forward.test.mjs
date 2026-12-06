import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROLES } from '../../runtime/lib/routing.mjs';
import { persistTriageRows } from '../../runtime/lib/triage-rows.mjs';
import { reviewMain } from '../../scripts/rt-entry.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';

const fakePi = `#!${process.execPath}
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.RT_FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(0);
`;

test('rt-review --issue: the stored blocking row of an earlier round reaches the reviewer prompt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-triage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pi'), fakePi);
  await chmod(join(bin, 'pi'), 0o755);
  const log = join(dir, 'calls.jsonl');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RT_FAKE_LOG: log };
  const roles = Object.fromEntries(ROLES.map((role) => [role, { mode: 'dispatch', harness: 'pi', family: ['chief', 'researcher'].includes(role) ? 'sonnet' : 'haiku', model: `test-${role}` }]));
  const config = join(dir, 'harness.json');
  await writeFile(config, JSON.stringify({ version: 1, defaultMode: 'native', mainSession: 'host-agent', roles, implementerRole: 'developer' }));
  const workspace = join(dir, 'ws');
  await mkdir(workspace);
  await persistTriageRows({
    file: join(workspace, '.roundtable', 'state', 'triage', '53.json'),
    issue: 53,
    rows: [{ finding_id: 'F1', disposition: 'blocking', reason: 'r1', evidence: 'a.mjs:1 fails', verifiedAt: '2026-01-01T00:00:00.000Z' }],
  });
  const out = { stderr: '' };
  const code = await reviewMain(['--workspace', workspace, '--issue', '53', '--config', config], {
    env, stdout: { write: () => true }, stderr: { write: (s) => { out.stderr += s; return true; } }, git: async () => SHA,
  });
  assert.equal(code, 0, out.stderr);
  const [argv] = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(argv.at(-1).includes('F1 (blocking)'));
});
