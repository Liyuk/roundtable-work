import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGates } from '../../runtime/lib/gates.mjs';
import { loadConfigLayers } from '../../runtime/lib/config-layers.mjs';
import { runShell } from '../../runtime/lib/worktree.mjs';

// Seams: runGates({ holdoutCommand, gates.holdout }) and loadConfigLayers({ name: 'limits' }) through the overlay.
// The holdout command is a private marker; no assertion may see it in a result, a prompt, or a worker-visible file.
const HOLDOUT = 'node holdout-zz-private/check.mjs --secret-scenario';
const RATIONALE = 'Reviewed the diff against the acceptance criteria and found no defects in the changed behaviour.';
const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function fixture({ holdoutCommand = null, holdout, gate0 = async () => ({ passed: true }) } = {}) {
  const calls = [];
  const records = new Map();
  const ledger = [];
  const store = { async load() { return { ledger }; }, async append(_id, entry) { ledger.push(entry); } };
  const gates = {
    gate0: async (args) => { calls.push(['gate0', args]); return gate0(args); },
    async reviewer(args) { calls.push(['reviewer', args]); return { passed: true, head: 'abc1234', rationale: RATIONALE }; },
  };
  if (holdout) gates.holdout = async (args) => { calls.push(['holdout', args]); return holdout(args); };
  const input = {
    issue: '731', head: 'abc1234', tree: 'tree-a', changedFiles: ['docs/notes.md'], pr: 90, holdoutCommand,
    models: { reviewer: 'model-review' }, store, gates,
    state: { async get(id) { return records.get(id); }, async put(id, value) { calls.push(['state:put', value]); records.set(id, structuredClone(value)); } },
    ci: { async requiredGreen() { return { green: true }; } },
    merge: { async squash() { calls.push(['merge']); return { merged: true }; } },
    github: { async getPullRequest() { return { body: 'Closes #731' }; }, async addLabel() {} },
  };
  return { input, calls };
}

const named = (calls, name) => calls.filter(([n]) => n === name);

test('unset holdoutCommand is a no-op: no provider call and Gate 0 passes', async () => {
  const f = fixture({ holdout: async () => { throw new Error('must not run'); } });
  const result = await runGates(f.input);
  assert.equal(result.status, 'merged');
  assert.equal(named(f.calls, 'holdout').length, 0);
});

test('a passing holdout lets Gate 0 pass and receives the command for the candidate head', async () => {
  const f = fixture({ holdoutCommand: HOLDOUT, holdout: async () => ({ exitCode: 0 }) });
  const result = await runGates(f.input);
  assert.equal(result.status, 'merged');
  assert.deepEqual(named(f.calls, 'holdout')[0][1], { issue: '731', head: 'abc1234', tree: 'tree-a', command: HOLDOUT });
});

test('the holdout runs only after the standard Gate 0 tests pass', async () => {
  const f = fixture({ holdoutCommand: HOLDOUT, holdout: async () => ({ exitCode: 0 }), gate0: async () => ({ passed: false, reason: 'tests failed' }) });
  const result = await runGates(f.input);
  assert.equal(result.status, 'blocked');
  assert.equal(named(f.calls, 'holdout').length, 0);
});

test('a failing holdout fails Gate 0 with no holdout path, command or source in the diagnostic', async () => {
  const f = fixture({ holdoutCommand: HOLDOUT, holdout: async () => ({ exitCode: 1 }) });
  const result = await runGates(f.input);
  assert.deepEqual([result.status, result.gate, result.hold], ['blocked', 'gate0', false]);
  assert.match(result.reason, /Holdout verification failed/);
  assert.doesNotMatch(JSON.stringify(result), /holdout-zz-private|check\.mjs|secret-scenario/);
  assert.equal(named(f.calls, 'merge').length, 0);
});

test('a throwing holdout holds Gate 0 without leaking its message', async () => {
  const f = fixture({ holdoutCommand: HOLDOUT, holdout: async () => { throw new Error(`cannot start ${HOLDOUT}`); } });
  const result = await runGates(f.input);
  assert.deepEqual([result.status, result.gate, result.hold], ['blocked', 'gate0', true]);
  assert.doesNotMatch(JSON.stringify(result), /holdout-zz-private/);
});

test('a configured holdout without an injected provider fails closed', async () => {
  const f = fixture({ holdoutCommand: HOLDOUT });
  const result = await runGates(f.input);
  assert.deepEqual([result.status, result.gate, result.hold], ['blocked', 'gate0', false]);
});

test('the holdout command never reaches the worker-visible gate calls or persisted gate state', async () => {
  const f = fixture({ holdoutCommand: HOLDOUT, holdout: async () => ({ exitCode: 0 }) });
  await runGates(f.input);
  const visible = f.calls.filter(([n]) => n !== 'holdout');
  assert.doesNotMatch(JSON.stringify(visible), /holdout-zz-private|secret-scenario/);
});

test('running the holdout in a candidate worktree writes no files there and leaves the command out of its contents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'holdout-wt-'));
  roots.push(dir);
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  mkdirSync(join(dir, 'src'));
  const before = readdirSync(dir, { recursive: true }).sort();
  const f = fixture({ holdoutCommand: 'exit 0', holdout: ({ command }) => runShell(command, { cwd: dir, timeoutMs: 10000 }).then((r) => ({ exitCode: r.code })) });
  assert.equal((await runGates(f.input)).status, 'merged');
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), before);
  for (const file of before) if (file.endsWith('.md')) assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /exit 0/);
});

test('holdoutCommand is overlay-only: the external overlay sets it, the in-repo and global layers cannot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'holdout-cfg-'));
  roots.push(root);
  const config = join(root, 'config');
  const workspace = join(root, 'ws');
  const env = { RTW_CONFIG_DIR: config };
  const home = root;
  mkdirSync(join(config, 'projects', 'demo'), { recursive: true });
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  const load = () => loadConfigLayers({ name: 'limits', workspace, env, home, projectId: 'demo' });

  const unset = await load();
  assert.equal(unset.values.holdoutCommand, null);

  writeFileSync(join(workspace, '.roundtable', 'limits.json'), JSON.stringify({ holdoutCommand: 'in-repo-cmd' }));
  writeFileSync(join(config, 'limits.json'), JSON.stringify({ holdoutCommand: 'global-cmd' }));
  const blocked = await load();
  assert.equal(blocked.values.holdoutCommand, null);
  assert.deepEqual(blocked.rejected.map(({ layer, key }) => [layer, key]), [['global', 'holdoutCommand'], ['project', 'holdoutCommand']]);
  assert.doesNotMatch(JSON.stringify(blocked.rejected), /in-repo-cmd|global-cmd/);

  rmSync(join(workspace, '.roundtable', 'limits.json'));
  rmSync(join(config, 'limits.json'));
  writeFileSync(join(config, 'projects', 'demo', 'limits.json'), JSON.stringify({ holdoutCommand: HOLDOUT }));
  const set = await load();
  assert.deepEqual([set.values.holdoutCommand, set.sources.holdoutCommand], [HOLDOUT, 'overlay']);
});
