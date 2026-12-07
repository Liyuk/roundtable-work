/** Production GitHub forge client via the host `gh` binary (parent env token only). */
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

import type {
  CompletionForge,
  ForgeCheckRun,
  ForgePullRequest,
} from './completion.ts';
import type { ForgeIssue } from './intake.ts';

const execFile = promisify(execFileCb);
const BUF = 16 * 1024 * 1024;

export type ForgeGitHubOptions = {
  workspace: string;
  gh?: string;
  env?: NodeJS.ProcessEnv;
};

type RepoView = { owner: string; repo: string; defaultBranch: string };

type GhIssue = {
  number: number;
  body: string;
  labels: { name: string }[];
  state?: string;
};

type GhPr = {
  number: number;
  body: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  mergedAt: string | null;
  mergeCommit?: { oid: string } | null;
};

async function run(
  cmd: string,
  args: string[],
  opts: ForgeGitHubOptions,
  cwd?: string,
): Promise<string> {
  const { stdout } = await execFile(cmd, args, {
    cwd: cwd ?? opts.workspace,
    env: opts.env ?? process.env,
    maxBuffer: BUF,
  });
  return stdout;
}

async function gh(args: string[], opts: ForgeGitHubOptions, cwd?: string): Promise<string> {
  return run(opts.gh ?? 'gh', args, opts, cwd);
}

async function ghJson<T>(args: string[], opts: ForgeGitHubOptions, cwd?: string): Promise<T> {
  return JSON.parse(await gh(args, opts, cwd)) as T;
}

function mapIssue(raw: GhIssue): ForgeIssue {
  return { number: raw.number, body: raw.body, labels: raw.labels.map((l) => l.name) };
}

function mapChecks(raw: {
  check_runs: Array<{ name: string; status: string; conclusion: string | null; id: number }>;
}): ForgeCheckRun[] {
  return raw.check_runs.map((r) => ({
    name: r.name,
    status: r.status as ForgeCheckRun['status'],
    conclusion: r.conclusion as ForgeCheckRun['conclusion'],
    runId: String(r.id),
  }));
}

function mapPr(raw: GhPr): ForgePullRequest {
  return {
    number: raw.number,
    headSha: raw.headRefOid,
    headRef: raw.headRefName,
    draft: raw.isDraft,
    merged: raw.mergedAt != null,
    body: raw.body,
  };
}

export async function createForgeClient(opts: ForgeGitHubOptions): Promise<CompletionForge> {
  let repoView: RepoView | null = null;
  const repo = async (): Promise<RepoView> => {
    if (repoView) return repoView;
    const row = await ghJson<{ nameWithOwner: string; defaultBranchRef: { name: string } }>(
      ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'],
      opts,
    );
    const [owner, name] = row.nameWithOwner.split('/');
    repoView = { owner, repo: name, defaultBranch: row.defaultBranchRef.name };
    return repoView;
  };

  const apiPath = async (tail: string) => {
    const r = await repo();
    return `repos/${r.owner}/${r.repo}/${tail}`;
  };

  const defaultOid = async (): Promise<string> => {
    const r = await repo();
    const ref = await ghJson<{ object: { oid: string } }>(
      ['api', `repos/${r.owner}/${r.repo}/git/ref/heads/${r.defaultBranch}`],
      opts,
    );
    return ref.object.oid;
  };

  const headQualifier = async (branch: string) => {
    const r = await repo();
    return `${r.owner}:${branch}`;
  };

  return {
    async listOpenIssues() {
      const rows = await ghJson<GhIssue[]>(['issue', 'list', '--state', 'open', '--json', 'number,body,labels'], opts);
      return rows.map(mapIssue);
    },

    async getIssue(number: number) {
      try {
        const row = await ghJson<GhIssue>(['issue', 'view', String(number), '--json', 'number,body,labels,state'], opts);
        return mapIssue(row);
      } catch {
        return null;
      }
    },

    async addComment(number: number, body: string) {
      await gh(['issue', 'comment', String(number), '--body', body], opts);
    },

    async findPullRequestForBranch(branch: string) {
      const head = await headQualifier(branch);
      const rows = await ghJson<Array<{ number: number; headRefOid: string }>>(
        ['pr', 'list', '--head', head, '--state', 'all', '--json', 'number,headRefOid', '--limit', '1'],
        opts,
      );
      const hit = rows[0];
      return hit ? { number: hit.number, headSha: hit.headRefOid } : null;
    },

    async createPullRequest(input: { branch: string; title: string; body: string }) {
      const url = await gh(
        ['pr', 'create', '--head', input.branch, '--title', input.title, '--body', input.body],
        opts,
      );
      const num = Number((url.match(/\/(\d+)\s*$/) ?? [])[1]);
      if (!Number.isFinite(num)) throw new Error('pull request create did not return a number');
      return { number: num };
    },

    async getPullRequest(number: number) {
      try {
        const row = await ghJson<GhPr>(
          ['pr', 'view', String(number), '--json', 'number,body,headRefName,headRefOid,isDraft,mergedAt'],
          opts,
        );
        return mapPr(row);
      } catch {
        return null;
      }
    },

    async getPullRequestDiff(number: number) {
      return gh(['pr', 'diff', String(number)], opts);
    },

    async listPullRequestFiles(number: number) {
      const row = await ghJson<{ files: Array<{ path: string }> }>(
        ['pr', 'view', String(number), '--json', 'files'],
        opts,
      );
      return row.files.map((f) => f.path);
    },

    async listCheckRuns(headSha: string) {
      const path = await apiPath(`commits/${headSha}/check-runs`);
      const raw = await ghJson<{ check_runs: Array<{ name: string; status: string; conclusion: string | null; id: number }> }>(
        ['api', path],
        opts,
      );
      return mapChecks(raw);
    },

    async listDefaultBranchCheckRuns() {
      return this.listCheckRuns(await defaultOid());
    },

    async isDefaultBranchGreen() {
      const sha = await defaultOid();
      const path = await apiPath(`commits/${sha}/status`);
      const row = await ghJson<{ state: string }>(['api', path], opts);
      return row.state === 'success';
    },

    async isPullRequestMerged(number: number) {
      const pr = await this.getPullRequest(number);
      return pr?.merged ?? false;
    },

    async squashMerge(number: number, expectedHead: string) {
      await gh(['pr', 'merge', String(number), '--squash', '--match-head-commit', expectedHead], opts);
    },

    async fileExistsOnDefaultBranch(path: string) {
      try {
        const r = await repo();
        await gh(['api', `repos/${r.owner}/${r.repo}/contents/${path}`, '-f', `ref=${r.defaultBranch}`], opts);
        return true;
      } catch {
        return false;
      }
    },

    async defaultBranchContains(commit: string) {
      const sha = await defaultOid();
      const path = await apiPath(`compare/${sha}...${commit}`);
      const row = await ghJson<{ status: string }>(['api', path], opts);
      return row.status === 'identical' || row.status === 'behind';
    },

    async getSquashCommitSha(pull: number, _head: string) {
      const row = await ghJson<GhPr>(
        ['pr', 'view', String(pull), '--json', 'mergeCommit'],
        opts,
      );
      return row.mergeCommit?.oid ?? null;
    },

    async prepareRevertBranch(mergeSha: string) {
      const r = await repo();
      const branch = `rt/revert-${mergeSha.slice(0, 7)}`;
      await run('git', ['-C', opts.workspace, 'fetch', 'origin', r.defaultBranch], opts);
      await run('git', ['-C', opts.workspace, 'switch', '-c', branch, `origin/${r.defaultBranch}`], opts);
      await run('git', ['-C', opts.workspace, 'revert', '--no-edit', mergeSha], opts);
      const headSha = (await run('git', ['-C', opts.workspace, 'rev-parse', 'HEAD'], opts)).trim();
      await run('git', ['-C', opts.workspace, 'push', '-u', 'origin', branch], opts);
      return { branch, headSha };
    },

    async rerunWorkflowRun(runId: string) {
      await gh(['run', 'rerun', runId], opts);
    },

    async listChildIssues(requirement: number) {
      const rows = await ghJson<Array<{ number: number; body: string; state: string }>>(
        ['issue', 'list', '--state', 'all', '--json', 'number,body,state', '--limit', '200'],
        opts,
      );
      const needle = `requirement: #${requirement}`;
      return rows
        .filter((row) => row.body.toLowerCase().includes(needle))
        .map((row) => ({ number: row.number, open: row.state === 'OPEN' }));
    },

    async closeIssue(number: number) {
      await gh(['issue', 'close', String(number)], opts);
    },

    async createIssue(input: { title: string; body: string; labels: readonly string[] }) {
      const args = ['issue', 'create', '--title', input.title, '--body', input.body];
      for (const label of input.labels) args.push('--label', label);
      const url = await gh(args, opts);
      const num = Number((url.match(/\/(\d+)\s*$/) ?? [])[1]);
      if (!Number.isFinite(num)) throw new Error('issue create did not return a number');
      return { number: num };
    },

    async addLabels(number: number, labels: readonly string[]) {
      if (!labels.length) return;
      const args = ['issue', 'edit', String(number)];
      for (const label of labels) args.push('--add-label', label);
      await gh(args, opts);
    },
  };
}