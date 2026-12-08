import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { formatAsk, parseAsk, settleAsks } from '../../runtime/ask.ts';
import { createForgeClient } from '../../runtime/forge-github.ts';
import { assertLanePush } from '../../runtime/git-github.ts';
import {
  createHarness,
  parseAgyUsage,
  quotaDecision,
  ROLE_RESULT_CONTRACT,
  runWithPolicy,
} from '../../runtime/harness.ts';
import { listedPaths, pullRequestBody } from '../../runtime/lanes.ts';
import { loadProjectConfig, defaultProjectConfig } from '../../runtime/project-config.ts';
import { writePendingPin } from '../../runtime/registry.ts';
import { childBody, splitOpenRequirements } from '../../runtime/split.ts';
import { main } from '../../runtime/cli.ts';
import { recordSupervisedStart, readActiveSha, writeActiveSha, writePreviousSha } from '../../runtime/upgrade.ts';
import { supervise, UPGRADE_RESTART_EXIT } from '../../runtime/supervisor.ts';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

function okResult(extra = {}) {
  return {
    status: 'SUCCESS',
    structured_output: {
      runId: 'r1',
      status: 'ok',
      verdict: 'pass',
      head: null,
      artifacts: [],
      evidence: [],
      usage: { input: 1, output: 1, parseOk: true },
    },
    usage: { input_tokens: 4, output_tokens: 5, thinking_tokens: 6, cache_read_tokens: 7, total_tokens: 22 },
    ...extra,
  };
}

function fakeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args, options });
    const answer = script(calls.at(-1));
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (answer.stderr) handle.onErr?.(Buffer.from(answer.stderr));
      if (answer.stdout) handle.onOut?.(Buffer.from(answer.stdout));
      handle.onClose?.(answer.code ?? 0, null);
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

test('agy usage lines and the quota pause are generic', () => {
  const probe = parseAgyUsage([
    'Gemini Models\tFive Hour Limit Remaining\t19%\t2026-12-08T00:00:00.000Z',
    'Gemini Models\tWeekly Limit Remaining\t40%\t2026-12-14T00:00:00.000Z',
  ].join('\n'));
  assert.equal(probe.fiveHourRemaining, 19);
  assert.equal(probe.weeklyRemaining, 40);
  const now = Date.parse('2026-12-07T00:00:00.000Z');
  const decision = quotaDecision(probe, { fiveHourMin: 20, weeklyMin: 15 }, now);
  assert.equal(decision.pause, true);
  assert.match(decision.reason, /five-hour remaining 19%/);
  assert.equal(decision.until, '2026-12-08T00:00:00.000Z');
  const open = quotaDecision(
    { fiveHourRemaining: 50, weeklyRemaining: 40, fiveHourReset: null, weeklyReset: null },
    { fiveHourMin: 20, weeklyMin: 15 },
    now,
  );
  assert.equal(open.pause, false);
});

test('agy accepts any model id, passes the verified flags, and retries once', async () => {
  let n = 0;
  const spawn = fakeSpawn(() => {
    n += 1;
    if (n === 1) {
      return { code: 0, stdout: JSON.stringify({ status: 'ERROR', error: 'model not found: demo-model' }), stderr: 'AGY_ERROR: retryable=true\n' };
    }
    return { code: 0, stdout: JSON.stringify(okResult()) };
  });
  const adapter = createHarness({
    role: { harness: 'agy', model: 'demo-model', effort: 'medium' },
    spawn,
  });
  const outcome = await runWithPolicy(adapter, {
    role: 'reviewer',
    prompt: 'review',
    worktree: tmpdir(),
    write: false,
    model: 'demo-model',
    timeoutSec: 30,
  }, { failedRounds: 0 });
  assert.equal(outcome.result.status, 'ok');
  assert.equal(outcome.tokens.thinking, 6);
  assert.equal(spawn.calls.length, 2);
  const args = spawn.calls[0].args;
  assert.ok(args.includes('--model'));
  assert.ok(args.includes('demo-model'));
  assert.ok(args.includes('--effort'));
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('json'));
  assert.ok(args.includes('--json-schema'));
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(args.includes('--print-timeout'));
  assert.equal(args[args.indexOf('--print-timeout') + 1], '30s');
  assert.ok(args.includes('--mode'));
  assert.ok(args.includes('plan'));
});

test('a retryable failure falls back to the configured model', async () => {
  const spawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({ status: 'ERROR', error: 'overloaded' }),
    stderr: 'AGY_ERROR: {"retryable":true}\n',
  }));
  const adapter = createHarness({ role: { harness: 'agy', model: 'first', effort: 'low' }, spawn });
  const outcome = await runWithPolicy(adapter, {
    role: 'implementer',
    prompt: 'go',
    worktree: tmpdir(),
    write: true,
    model: 'first',
    timeoutSec: 15,
  }, { fallbackModel: 'second', failedRounds: 2, escalationModel: 'third' });
  assert.equal(outcome.result.status, 'error');
  assert.deepEqual(spawn.calls.map((call) => call.args[call.args.indexOf('--model') + 1]), ['third', 'third', 'second']);
});

test('the command adapter passes a free model id and puts the contract in the prompt', async () => {
  const spawn = fakeSpawn((call) => {
    const prompt = call.options.env.ROUNDTABLE_PROMPT;
    assert.match(prompt, /RoleResult/);
    assert.equal(prompt.includes(ROLE_RESULT_CONTRACT.slice(0, 20)), true);
    return { code: 0, stdout: JSON.stringify(okResult().structured_output) };
  });
  const adapter = createHarness({
    role: { harness: 'command', model: 'composer-2.5', command: 'fake-cli --model {model}', jsonSchema: false },
    spawn,
  });
  const outcome = await adapter.run({
    role: 'implementer',
    prompt: 'implement',
    worktree: tmpdir(),
    write: true,
    model: 'composer-2.5',
    timeoutSec: 10,
  });
  assert.equal(outcome.result.status, 'ok');
  assert.equal(spawn.calls[0].command, 'fake-cli');
  assert.deepEqual(spawn.calls[0].args, ['--model', 'composer-2.5']);
  assert.equal(spawn.calls[0].options.env.ROUNDTABLE_MODE, 'write');
});

test('lane push refuses the default branch and any branch other than rt/<n>', () => {
  assert.doesNotThrow(() => assertLanePush('rt/12', 'main'));
  assert.throws(() => assertLanePush('main', 'main'), /default branch/);
  assert.throws(() => assertLanePush('feature', 'main'), /rt\/<issue>/);
});

test('pull request body closes the issue and ends with the sign-off', () => {
  const body = pullRequestBody(12);
  assert.match(body, /Closes #12/);
  assert.equal(body.trim().split('\n').at(-1), '— 鹿目圆');
});

test('listed paths come from a Files line and from path tokens', () => {
  const paths = listedPaths('<!-- secret -->\nFiles: runtime/a.ts, test/a.test.mjs\nSee `docs/design/v2.md`.');
  assert.ok(paths.includes('runtime/a.ts'));
  assert.ok(paths.includes('test/a.test.mjs'));
  assert.ok(paths.includes('docs/design/v2.md'));
});

test('this repo config selects agy and does not pin a vendor check in the loader', async () => {
  const config = await loadProjectConfig(repoRoot);
  assert.equal(config.lanes, 3);
  assert.equal(config.pinAfterMerge, true);
  assert.equal(config.checkCommand, 'node scripts/check.mjs');
  for (const role of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    assert.equal(config.roles[role].harness, 'agy');
    assert.equal(config.roles[role].model, 'gemini-4-hydrogen-medium');
  }
  assert.equal(config.fallbackModel, 'gemini-4-neon-medium');
  assert.equal(config.escalationModel, 'gemini-4-neon-high');
});

test('squash merge is gh pr merge --squash with an empty body', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-merge-'));
  const log = join(root, 'gh.log');
  const gh = join(root, 'gh');
  writeFileSync(gh, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(0);
`);
  writeFileSync(gh, readFileSync(gh, 'utf8'), { mode: 0o755 });
  const { chmodSync } = await import('node:fs');
  chmodSync(gh, 0o755);
  const forge = await createForgeClient({ workspace: root, gh, env: { ...process.env, FAKE_GH_LOG: log } });
  await forge.squashMergeEmpty(7);
  const row = JSON.parse(readFileSync(log, 'utf8').trim());
  assert.deepEqual(row, ['pr', 'merge', '7', '--squash', '--body', '']);
  rmSync(root, { recursive: true, force: true });
});

test('add migrates settings once and registers the project', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-add-home-'));
  const repo = mkdtempSync(join(tmpdir(), 'rt-add-repo-'));
  mkdirSync(join(repo, '.roundtable'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'acme/widget'], { cwd: repo });
  writeFileSync(join(repo, '.roundtable', 'settings.json'), JSON.stringify({
    version: 1,
    e2e: { command: 'node scripts/check.mjs', timeoutMs: 1, checkName: 'e2e' },
    roles: {
      implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    },
    merge: { safetyPaths: ['docs/design/v2.md'], requiredChecks: ['check'] },
  }));
  const lines = [];
  const code = await main(['add', repo], {
    home,
    cwd: repo,
    stdout: { write: (text) => { lines.push(String(text)); } },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0, lines.join(''));
  assert.match(lines.join(''), /registered acme\/widget/);
  assert.match(lines.join(''), /wrote \.roundtable\.yml/);
  const yml = readFileSync(join(repo, '.roundtable.yml'), 'utf8');
  assert.match(yml, /node scripts\/check\.mjs/);
  assert.match(yml, /composer-2\.5/);
  const registry = JSON.parse(readFileSync(join(home, '.roundtable', 'registry.json'), 'utf8'));
  assert.equal(registry.projects[0].slug, 'acme__widget');
  assert.equal(registry.projects[0].checkout.includes(repo) || registry.projects[0].checkout === repo, true);
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

test('an ask times out to the default and a split files linked children', async () => {
  const ask = { question: 'Ship the migration?', options: ['continue', 'block'], defaultOption: 'block', timeout: '1h' };
  const text = formatAsk(ask);
  assert.deepEqual(text.split('\n'), [
    'Question: Ship the migration?',
    'Options: continue | block',
    'Default: block',
    'Timeout: 1h',
  ]);
  assert.deepEqual(parseAsk(text).defaultOption, 'block');
  const issue = {
    number: 20,
    title: 'Split me',
    body: 'Parent requirement',
    labels: ['rt:requirement', 'rt:go', 'rt:ask'],
    state: 'open',
  };
  const comments = [{ number: 20, body: text, createdAt: '2020-01-01T00:00:00.000Z' }];
  const forge = {
    async listIssues() { return [issue]; },
    async listComments(number) { return comments.filter((row) => row.number === number); },
    async comment(_number, body) { comments.push({ number: 20, body, createdAt: '2026-01-01T00:00:00.000Z' }); },
    async addLabels(_number, labels) { issue.labels.push(...labels); },
    async removeLabels(_number, labels) { issue.labels = issue.labels.filter((label) => !labels.includes(label)); },
    async createIssue() { throw new Error('not in this test'); },
  };
  const settled = await settleAsks(forge, Date.parse('2026-06-01T00:00:00.000Z'));
  assert.equal(settled, 1);
  assert.equal(issue.labels.includes('rt:ask'), false);
  assert.equal(issue.labels.includes('rt:blocked'), true);
  assert.match(comments.at(-1).body, /Resolved: default/);

  const parent = {
    number: 30,
    title: 'Requirement',
    body: 'Split the queue',
    labels: ['rt:requirement', 'rt:go'],
    state: 'open',
  };
  const created = [];
  const payload = JSON.stringify({
    children: [{ title: 'Child A', body: 'Do the small change.', files: ['runtime/a.ts'] }],
  });
  const splitForge = {
    async listIssues() { return [parent, ...created]; },
    async createIssue(input) {
      const child = { number: 31, title: input.title, body: input.body, labels: [...input.labels], state: 'open' };
      created.push(child);
      return { number: 31 };
    },
    async removeLabels(_number, labels) { parent.labels = parent.labels.filter((label) => !labels.includes(label)); },
    async addLabels() {},
    async comment() {},
    async listComments() { return []; },
  };
  const harness = {
    name: 'command',
    supportsJsonSchema: false,
    async run() {
      return {
        result: {
          runId: 'split-1',
          status: 'ok',
          verdict: null,
          head: null,
          artifacts: [],
          evidence: [payload],
          usage: { input: 1, output: 1, parseOk: true },
        },
        retryable: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  const config = defaultProjectConfig();
  config.roles.splitter = { harness: 'command', model: 'any-model', command: 'fake' };
  const filed = await splitOpenRequirements({ config, forge: splitForge, harness, worktree: tmpdir() });
  assert.equal(filed, 1);
  assert.equal(parent.labels.includes('rt:go'), false);
  assert.equal(parent.labels.includes('rt:requirement'), true);
  assert.equal(created[0].labels.includes('rt:go'), true);
  assert.match(created[0].body, /Parent: #30/);
  assert.match(created[0].body, /runtime\/a\.ts/);
  assert.match(childBody(30, { title: 'Child A', body: 'x', files: ['runtime/a.ts'] }), /Files: runtime\/a\.ts/);
});

test('a pin that fails its start budget rolls back and reports the merged issue', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-pin-home-'));
  const releases = join(home, 'releases');
  mkdirSync(join(releases, 'bbbb', 'bin'), { recursive: true });
  writeFileSync(join(releases, 'bbbb', 'bin', 'roundtable.ts'), '#!/usr/bin/env node\n');
  await writePreviousSha(releases, 'aaaa');
  await writeActiveSha(releases, 'bbbb');
  await writePendingPin(home, { sha: 'bbbb', slug: 'acme__widget', issue: 11 });
  const startsAt = join(home, '.roundtable', 'supervisor-starts');
  for (let i = 0; i < 5; i += 1) await recordSupervisedStart(startsAt);
  const seen = [];
  const code = await supervise({
    home,
    env: { ...process.env, ROUNDTABLE_SUPERVISOR: 'launchd' },
    entryPath: join(releases, 'bbbb', 'bin', 'roundtable.ts'),
    releasesRoot: releases,
    once: true,
    upgradeForge: {
      async defaultBranchHead() { return 'aaaa'; },
      async createIssue() { return { number: 99 }; },
    },
    onRollback: async (pending) => { seen.push(pending); },
  });
  assert.equal(code, UPGRADE_RESTART_EXIT);
  assert.equal(seen[0].issue, 11);
  assert.equal(await readActiveSha(releases), 'aaaa');
  rmSync(home, { recursive: true, force: true });
});
