import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkTokenBudget, freshCounters, loadBudget, saveBudget } from '../../runtime/lib/budget.mjs';
import { loadConfigLayers } from '../../runtime/lib/config-layers.mjs';
import { IN_REPO_DIR } from '../../runtime/lib/project-paths.mjs';
import { recordUsageRow } from '../../runtime/lib/usage-ledger.mjs';
import { main } from '../../bin/rt-chief.mjs';

// The front Chief lock follows process.env (see startFrontChief), so this file takes it in a private anchor, as rt-chief-env.test.mjs does.
const ANCHOR = await mkdtemp(join(tmpdir(), 'token-budget-anchor-'));
process.env.RTW_STATE_DIR = ANCHOR;
after(() => rm(ANCHOR, { recursive: true, force: true }));

// Seams: checkTokenBudget (pure), loadBudget (persisted flag), loadConfigLayers (limits tighten-only rules), and main('start') with RT_ISSUE.
// Every file lives in a temp dir; the real home and config are never read (RTW_CONFIG_DIR points at an empty temp dir).
const DEFAULTS = resolve(import.meta.dirname, '../../runtime/defaults/limits.json');
const CAP = 1000;
const at = (used) => checkTokenBudget(freshCounters('725'), { used, cap: CAP, warnRatio: 0.8 });

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'token-budget-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('under the cap the check continues with the actual used and cap', () => {
  assert.deepEqual(pick(at(799)), { decision: 'continue', used: 799, cap: CAP });
});

test('exactly at 80% of the cap the check warns once and records the flag', () => {
  const r = at(800);
  assert.deepEqual(pick(r), { decision: 'warn', used: 800, cap: CAP });
  assert.equal(r.counters.tokenWarned, true);
});

test('after the warning is recorded the same band continues without warning again', () => {
  const warned = at(800).counters;
  const again = checkTokenBudget(warned, { used: 900, cap: CAP, warnRatio: 0.8 });
  assert.deepEqual(pick(again), { decision: 'continue', used: 900, cap: CAP });
});

test('at 100% of the cap the check hard-stops with budget_exceeded and the actual used', () => {
  assert.deepEqual(pick(at(1000)), { decision: 'stop', reason: 'budget_exceeded', used: 1000, cap: CAP });
  assert.deepEqual(pick(at(1234)), { decision: 'stop', reason: 'budget_exceeded', used: 1234, cap: CAP });
});

test('a cap of 0 disables the budget: the check always continues', () => {
  const r = checkTokenBudget(freshCounters('725'), { used: 10 ** 9, cap: 0, warnRatio: 0.8 });
  assert.deepEqual(pick(r), { decision: 'continue', used: 10 ** 9, cap: 0 });
});

test('a counters file written before tokenWarned existed still loads, with the flag false', async () => {
  await withDir(async (dir) => {
    const path = join(dir, '725.json');
    const { tokenWarned, ...legacy } = freshCounters('725');
    await writeFile(path, JSON.stringify(legacy));
    assert.equal((await loadBudget(path, '725')).tokenWarned, false);
  });
});

test('the warn-once flag persists across a save and reload', async () => {
  await withDir(async (dir) => {
    const path = join(dir, '725.json');
    await saveBudget(path, at(800).counters);
    assert.equal((await loadBudget(path, '725')).tokenWarned, true);
  });
});

// Layer rules for the limits config: the project file is the upper layer, the global file the lower one.
async function limits(global, project, defaults) {
  return withDir(async (dir) => {
    const globalPath = join(dir, 'global.json');
    const workspace = join(dir, 'ws');
    await mkdir(join(workspace, IN_REPO_DIR), { recursive: true });
    const defaultsPath = join(dir, 'defaults.json');
    await writeFile(defaultsPath, JSON.stringify(defaults ?? JSON.parse(await readFile(DEFAULTS, 'utf8'))));
    if (global !== undefined) await writeFile(globalPath, JSON.stringify(global));
    if (project !== undefined) await writeFile(join(workspace, IN_REPO_DIR, 'limits.json'), JSON.stringify(project));
    return loadConfigLayers({ name: 'limits', workspace, globalPath, defaultsPath, env: { RTW_CONFIG_DIR: dir } });
  });
}

test('the shipped defaults set maxIssueOutputTokens 250000 and warnRatio 0.8', async () => {
  const r = await limits();
  assert.equal(r.values.maxIssueOutputTokens, 250000);
  assert.equal(r.values.warnRatio, 0.8);
});

test('layer rule: an overlay 0 is rejected when the lower layer is positive', async () => {
  const r = await limits({ maxIssueOutputTokens: 1000 }, { maxIssueOutputTokens: 0 });
  assert.deepEqual([r.values.maxIssueOutputTokens, r.sources.maxIssueOutputTokens], [1000, 'global']);
  assert.deepEqual(r.rejected.map(({ layer, key }) => [layer, key]), [['project', 'maxIssueOutputTokens']]);
});

test('layer rule: a 0 may be kept when the lower layer is also 0, and a positive upper value replaces a 0 lower value', async () => {
  const zero = { maxIssueOutputTokens: 0, warnRatio: 0.8 };
  assert.equal((await limits({ maxIssueOutputTokens: 0 }, { maxIssueOutputTokens: 0 }, zero)).values.maxIssueOutputTokens, 0);
  const r = await limits({ maxIssueOutputTokens: 0 }, { maxIssueOutputTokens: 500 }, zero);
  assert.deepEqual([r.values.maxIssueOutputTokens, r.sources.maxIssueOutputTokens], [500, 'project']);
});

test('layer rule: a lower positive overlay value is accepted, a higher one is rejected', async () => {
  const lower = await limits({ maxIssueOutputTokens: 1000 }, { maxIssueOutputTokens: 400 });
  assert.deepEqual([lower.values.maxIssueOutputTokens, lower.sources.maxIssueOutputTokens], [400, 'project']);
  const higher = await limits({ maxIssueOutputTokens: 1000 }, { maxIssueOutputTokens: 2000 });
  assert.deepEqual([higher.values.maxIssueOutputTokens, higher.rejected.length], [1000, 1]);
});

test('layer rule: warnRatio may only be lowered and must stay in (0, 1]', async () => {
  const lower = await limits({ warnRatio: 0.8 }, { warnRatio: 0.5 });
  assert.deepEqual([lower.values.warnRatio, lower.sources.warnRatio], [0.5, 'project']);
  for (const bad of [0.9, 0, 1.5]) {
    const r = await limits({ warnRatio: 0.8 }, { warnRatio: bad });
    assert.deepEqual([r.values.warnRatio, r.rejected.map(({ key }) => key)], [0.8, ['warnRatio']], String(bad));
  }
});

test('layer rule: a wrong type fails the load and the error names only the key', async () => {
  await assert.rejects(limits(undefined, { maxIssueOutputTokens: 'not-a-number' }), (err) => /maxIssueOutputTokens/.test(err.message) && !err.message.includes('not-a-number'));
  await assert.rejects(limits(undefined, { warnRatio: 'not-a-number' }), (err) => /warnRatio/.test(err.message) && !err.message.includes('not-a-number'));
});

// Wiring: the chief start checks the issue's output tokens before launching a wake.
const chiefDispatch = async (dir) => {
  const harnessConfig = join(dir, 'harness.config.json');
  await writeFile(harnessConfig, JSON.stringify({ version: 1, defaultMode: 'native', mainSession: 'host-agent', roles: { chief: { mode: 'dispatch', harness: 'pi', model: 'example/chief-model', family: 'opus' } }, implementerRole: 'developer' }));
  return harnessConfig;
};

async function wiring(dir, { used, issue = '725', cap = CAP }) {
  const ws = join(dir, 'ws');
  await mkdir(join(ws, IN_REPO_DIR), { recursive: true });
  await writeFile(join(ws, IN_REPO_DIR, 'limits.json'), JSON.stringify({ maxIssueOutputTokens: cap }));
  await writeFile(join(dir, 'role.md'), '# Chief role');
  if (used > 0) await recordUsageRow(join(ws, IN_REPO_DIR), { issue, role: 'chief', harness: 'pi', model: 'm', wallMs: 1, at: 1, usageKnown: true, inputTokens: 1, outputTokens: used });
  const launches = [];
  const err = [];
  const env = { PATH: process.env.PATH, RT_AGENT_BIN: process.execPath, RT_GH_REPO: 'acme/widgets', RTW_CONFIG_DIR: join(dir, 'cfg'), RTW_STATE_DIR: join(dir, 'anchor'), ...(issue ? { RT_ISSUE: issue } : {}) };
  const harness = await chiefDispatch(dir);
  const run = () => main(['start', '--workspace', ws, '--role-prompt', join(dir, 'role.md')], {
    env,
    harnessConfig: harness,
    stdout: { write: () => true },
    stderr: { write: (s) => { err.push(s); return true; } },
    execute: async () => '',
    launch: async (args) => { launches.push(args); return 0; },
  });
  return { run, launches, err: () => err.join('') };
}

const pick = ({ decision, reason, used, cap }) => (decision === 'stop' ? { decision, reason, used, cap } : { decision, used, cap });

test('chief start: a stop does not launch the session, prints one budget_exceeded line, and exits non-zero', async () => {
  await withDir(async (dir) => {
    const w = await wiring(dir, { used: 1000 });
    assert.notEqual(await w.run(), 0);
    assert.deepEqual(w.launches, []);
    assert.match(w.err(), /budget_exceeded/);
    assert.match(w.err(), /used=1000/);
    assert.match(w.err(), /cap=1000/);
  });
});

test('chief start: a warn prints one warning line and still launches', async () => {
  await withDir(async (dir) => {
    const w = await wiring(dir, { used: 800 });
    assert.equal(await w.run(), 0);
    assert.equal(w.launches.length, 1);
    assert.equal(w.err().split('\n').filter((l) => /budget/.test(l)).length, 1);
    assert.equal(JSON.parse(await readFile(join(dir, 'ws', IN_REPO_DIR, 'state', 'budget', '725.json'), 'utf8')).tokenWarned, true);
  });
});

test('chief start: the warning is emitted once across restarts', async () => {
  await withDir(async (dir) => {
    const w = await wiring(dir, { used: 800 });
    assert.equal(await w.run(), 0);
    assert.equal(await w.run(), 0);
    assert.equal(w.err().split('\n').filter((l) => /budget/.test(l)).length, 1);
  });
});

test('chief start: with no RT_ISSUE the token check is skipped and the session launches', async () => {
  await withDir(async (dir) => {
    const w = await wiring(dir, { used: 5000, issue: null });
    assert.equal(await w.run(), 0);
    assert.equal(w.launches.length, 1);
  });
});
