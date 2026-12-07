import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { resolveProductionClients } from '../../runtime/cli.ts';
import { createForgeClient } from '../../runtime/forge-github.ts';
import { createGitClient } from '../../runtime/git-github.ts';
import { spawnChildEnv } from '../../runtime/pipeline.ts';

const GIT = '/usr/bin/git';

function git(args, cwd) {
  execFileSync(GIT, args, { cwd, stdio: 'pipe' });
}

function writeFakeGh(binDir, logPath) {
  const script = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
const sub = args[0] + ' ' + args[1];
if (sub === 'repo view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (sub === 'issue list') {
  writeFileSync(1, JSON.stringify([
    { number: 9, body: 'Requirement: #1\\nTest: t.mjs', labels: [{ name: 'rt:go' }], state: 'OPEN' },
    { number: 2, body: 'Requirement: #1\\nchild', labels: [], state: 'CLOSED' },
  ]));
  process.exit(0);
}
if (sub === 'pr list') {
  writeFileSync(1, JSON.stringify([{ number: 44, headRefOid: 'abc12345' }]));
  process.exit(0);
}
if (sub === 'pr view') {
  const wantsMerge = args.includes('mergeCommit');
  const wantsFiles = args.includes('files');
  if (wantsMerge) writeFileSync(1, JSON.stringify({ mergeCommit: { oid: 'deadbeef' } }));
  else if (wantsFiles) writeFileSync(1, JSON.stringify({ files: [{ path: 'docs/x.md' }] }));
  else writeFileSync(1, JSON.stringify({ number: 44, body: 'Closes #9', headRefName: 'rt/9', headRefOid: 'abc12345', isDraft: false, mergedAt: null }));
  process.exit(0);
}
if (args[0] === 'api') {
  if (args[1].includes('/contents/')) process.exit(0);
  if (args[1].includes('/status')) { writeFileSync(1, JSON.stringify({ state: 'success' })); process.exit(0); }
  if (args[1].includes('/compare/')) { writeFileSync(1, JSON.stringify({ status: 'identical' })); process.exit(0); }
  if (args[1].includes('/check-runs')) {
    writeFileSync(1, JSON.stringify({ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', id: 7 }] }));
    process.exit(0);
  }
  if (args[1].includes('/git/ref/')) {
    writeFileSync(1, JSON.stringify({ object: { oid: 'defaultsha1' } }));
    process.exit(0);
  }
}
if (sub === 'pr diff') { writeFileSync(1, '+diff'); process.exit(0); }
if (sub === 'pr create') { writeFileSync(1, 'https://example.test/pull/55\\n'); process.exit(0); }
if (sub === 'pr merge') process.exit(0);
if (sub === 'issue create') { writeFileSync(1, 'https://example.test/issues/88\\n'); process.exit(0); }
if (sub === 'issue comment' || sub === 'issue close' || sub === 'issue edit') process.exit(0);
if (sub === 'run rerun') process.exit(0);
process.stderr.write('unhandled: ' + sub + '\\n');
process.exit(1);
`;
  const path = join(binDir, 'gh');
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function writeFakeGit(binDir, logPath) {
  const realGit = GIT;
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const log = process.env.FAKE_GIT_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit', env: process.env });
process.exit(r.status ?? 1);
`;
  const path = join(binDir, 'git');
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function readLog(logPath) {
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function workspaceWithBareRemote(t) {
  const root = mkdtempSync(join(tmpdir(), 'rt-clients-'));
  const bare = join(root, 'remote.git');
  const workspace = join(root, 'ws');
  mkdirSync(bare, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  git(['init', '-q', '--bare', '-b', 'main'], bare);
  git(['init', '-q', '-b', 'main'], workspace);
  git(['remote', 'add', 'origin', bare], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], workspace);
  git(['push', '-u', 'origin', 'main'], workspace);
  git(['fetch', 'origin'], workspace);
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], workspace);
  await mkdir(join(workspace, '.roundtable', 'state'), { recursive: true });
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const ghLog = join(root, 'gh-log.ndjson');
  const gitLog = join(root, 'git-log.ndjson');
  writeFakeGh(binDir, ghLog);
  writeFakeGit(binDir, gitLog);
  const parentEnv = {
    ...process.env,
    PATH: `${binDir}:/usr/bin:${process.env.PATH ?? ''}`,
    GITHUB_TOKEN: 'parent-token-must-not-leak',
    FAKE_GH_LOG: ghLog,
    FAKE_GIT_LOG: gitLog,
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { workspace, ghLog, gitLog, parentEnv, ghPath: join(binDir, 'gh') };
}

test('resolveProductionClients loads forge and git modules', async (t) => {
  const { workspace } = await workspaceWithBareRemote(t);
  const { forge, git: gitClient } = await resolveProductionClients(workspace);
  assert.equal(typeof forge.listOpenIssues, 'function');
  assert.equal(typeof gitClient.ensureWorktree, 'function');
});

test('forge client uses gh with parent env token; child env omits it', async (t) => {
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t);
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  await forge.listOpenIssues();
  await forge.squashMerge(44, 'abc12345');
  const lines = readLog(ghLog);
  const merge = lines.find((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.ok(merge, 'expected merge invocation');
  assert.ok(merge.includes('--match-head-commit'));
  assert.equal(merge.includes('--admin'), false);
  assert.equal(merge[merge.indexOf('--match-head-commit') + 1], 'abc12345');

  const child = spawnChildEnv(parentEnv);
  assert.equal(child.GITHUB_TOKEN, undefined);
  assert.equal(child.GH_TOKEN, undefined);

  const children = await forge.listChildIssues(1);
  assert.deepEqual(children.sort((a, b) => a.number - b.number), [
    { number: 2, open: false },
    { number: 9, open: true },
  ]);
});

test('git client keeps worktrees under the state directory and never force-pushes main', async (t) => {
  const { workspace, gitLog, parentEnv } = await workspaceWithBareRemote(t);
  const gitClient = await createGitClient({ workspace, env: parentEnv });
  const branch = 'rt/9';
  const wt = await gitClient.ensureWorktree(9, branch);
  assert.ok(wt.includes(join('.roundtable', 'state', 'worktrees', '9')));
  await gitClient.pushBranch(branch, wt);
  const head = execFileSync(GIT, ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await gitClient.checkoutHead(wt, head);

  const mainWt = await gitClient.ensureWorktree(0, 'main');
  await gitClient.pushBranch('main', mainWt);

  const pushes = readLog(gitLog).filter((args) => args[1] === 'push' || (args[0] === '-C' && args[2] === 'push'));
  assert.ok(pushes.length >= 2, 'expected push invocations');
  for (const args of pushes) {
    assert.equal(args.some((token) => token === '--force' || token === '-f'), false);
    const ref = args[args.length - 1];
    if (ref === 'main') {
      assert.equal(args.includes('+'), false);
    }
  }
});

test('forge client implements pull request and check helpers', async (t) => {
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t);
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const found = await forge.findPullRequestForBranch('rt/9');
  assert.deepEqual(found, { number: 44, headSha: 'abc12345' });
  const pr = await forge.getPullRequest(44);
  assert.equal(pr.headRef, 'rt/9');
  assert.equal(await forge.getPullRequestDiff(44), '+diff');
  assert.deepEqual(await forge.listPullRequestFiles(44), ['docs/x.md']);
  const checks = await forge.listCheckRuns('abc12345');
  assert.equal(checks[0].name, 'ci');
  assert.equal(checks[0].runId, '7');
  assert.equal(await forge.isDefaultBranchGreen(), true);
  assert.equal(await forge.fileExistsOnDefaultBranch('docs/x.md'), true);
  assert.equal(await forge.defaultBranchContains('deadbeef'), true);
  assert.equal(await forge.getSquashCommitSha(44, 'abc12345'), 'deadbeef');
  const created = await forge.createPullRequest({ branch: 'rt/9', title: 't', body: 'b' });
  assert.equal(created.number, 55);
  const issue = await forge.createIssue({ title: 'x', body: 'y', labels: ['rt:go'] });
  assert.equal(issue.number, 88);
  await forge.rerunWorkflowRun('99');
  await forge.addComment(9, 'note');
  await forge.closeIssue(9);
  await forge.addLabels(9, ['rt:blocked']);
});