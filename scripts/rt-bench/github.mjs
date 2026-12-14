// rt-bench GitHub source reader. Fetches issues and merged PRs via `gh` (execFile, no shell)
// and normalizes them to the shape expected by metrics-li.mjs, metrics-l-self.mjs, metrics-q.mjs, metrics-d.mjs and metrics-cost.mjs.
import { execFile } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const runGh = async (args) => JSON.parse((await exec('gh', args, { maxBuffer: 16 * 1024 * 1024 })).stdout);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PROJECT_DIR_REPO_RE = /^([A-Za-z0-9_.-]+)__([A-Za-z0-9_.-]+)$/;
const REVERT_LINE = /^\s*(?:Revert of|revertOf:)\s+#(\d+)\b/im;

export function emptyGitHub() {
  return { asOf: undefined, issues: [], prs: [] };
}

export function deriveRepo({ repo, projectDir, stateDir } = {}) {
  if (typeof repo === 'string' && REPO_RE.test(repo)) return repo;
  if (typeof projectDir === 'string') {
    const match = PROJECT_DIR_REPO_RE.exec(basename(projectDir));
    if (match) return `${match[1]}/${match[2]}`;
  }
  if (typeof stateDir === 'string') {
    const match = PROJECT_DIR_REPO_RE.exec(basename(dirname(resolve(stateDir))));
    if (match) return `${match[1]}/${match[2]}`;
  }
  return null;
}

function parseRevertOf(body) {
  if (typeof body !== 'string') return undefined;
  const match = REVERT_LINE.exec(body);
  if (!match) return undefined;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function normalizeIssue(issue) {
  return {
    number: issue.number,
    createdAt: issue.createdAt,
    closedAt: issue.closedAt ?? null,
    stateReason: typeof issue.stateReason === 'string' && issue.stateReason.length > 0
      ? issue.stateReason.toLowerCase()
      : null,
    labels: Array.isArray(issue.labels)
      ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter((n) => typeof n === 'string')
      : [],
    body: typeof issue.body === 'string' ? issue.body : '',
  };
}

function normalizeAuthor(author) {
  return {
    login: typeof author?.login === 'string' ? author.login : null,
    isBot: author?.is_bot === true || author?.isBot === true,
  };
}

function normalizePr(pr) {
  return {
    number: pr.number,
    title: typeof pr.title === 'string' ? pr.title : '',
    mergedAt: pr.mergedAt ?? null,
    headRefName: typeof pr.headRefName === 'string' ? pr.headRefName : null,
    author: normalizeAuthor(pr.author),
    closes: Array.isArray(pr.closingIssuesReferences)
      ? pr.closingIssuesReferences
        .map((r) => (typeof r === 'number' ? r : r?.number))
        .filter((n) => Number.isSafeInteger(n) && n > 0)
      : [],
    revertOf: parseRevertOf(pr.body),
  };
}

function classifyMergeBy(pr) {
  if (typeof pr.headRefName === 'string' && (pr.headRefName.startsWith('ss/') || pr.headRefName.startsWith('rt/'))) return 'loop';
  const login = typeof pr.author?.login === 'string' ? pr.author.login : '';
  if (pr.author?.isBot === true || pr.author?.is_bot === true || login.endsWith('[bot]')) return 'bot';
  return 'human';
}

export function mergesFromGitHub(github) {
  const prs = Array.isArray(github?.prs) ? github.prs : [];
  const events = [];
  for (const pr of prs) {
    if (pr?.mergedAt == null) continue;
    const event = {
      at: pr.mergedAt,
      pr: pr.number,
      by: classifyMergeBy(pr),
    };
    if (pr.revertOf !== undefined) {
      event.revertOf = pr.revertOf;
    }
    events.push(event);
  }
  return { asOf: github?.asOf, events };
}

export async function readGitHub({ repo, run = runGh, now = () => Date.now() } = {}) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    throw new TypeError(`Invalid repo: ${repo}`);
  }
  const [rawIssues, rawPrs] = await Promise.all([
    run(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '1000', '--json', 'number,createdAt,closedAt,stateReason,labels,body']),
    run(['pr', 'list', '--repo', repo, '--state', 'merged', '--limit', '1000', '--json', 'number,title,mergedAt,closingIssuesReferences,body,headRefName,author']),
  ]);
  if (!Array.isArray(rawIssues) || !Array.isArray(rawPrs)) {
    throw new TypeError('Invalid GitHub response: expected arrays');
  }
  return {
    asOf: now(),
    issues: rawIssues.map(normalizeIssue),
    prs: rawPrs.map(normalizePr),
  };
}
