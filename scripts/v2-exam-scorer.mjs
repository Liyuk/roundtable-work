// v2 exam scorer: read project journals and print the 72-hour exam counters.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { ACTION_KIND, ACTIONS_FILE } from '../runtime/completion.ts';
import { INBOX_KIND, roleUsageTokens } from '../runtime/intake.ts';
import { readJsonlJournal } from '../runtime/inbox.ts';

const STATE = '.roundtable/state';
const INBOX_FILE = 'inbox.jsonl';

const USAGE_INBOX_KINDS = new Set([
  INBOX_KIND.implementerRun,
  INBOX_KIND.implementerFail,
  INBOX_KIND.review,
]);

function loadJournalRows(root, file, acceptType) {
  const path = join(root, STATE, file);
  return readJsonlJournal(path, (slice) => JSON.parse(slice.toString()))
    .filter((line) => line.type === acceptType)
    .map((line) => ({
      id: line.id,
      kind: line.kind,
      body: line.body,
      at: line.at,
    }));
}

function issueNumber(body) {
  const issue = body?.issue;
  return typeof issue === 'number' && Number.isFinite(issue) ? issue : null;
}

function requirementNumber(body) {
  const req = body?.requirement;
  return typeof req === 'number' && Number.isFinite(req) ? req : null;
}

/** Pure scoring from journal rows; formulas live only here. */
export function scoreExamCounters({ inboxRows, actionRows }) {
  const merges = actionRows.filter((row) => row.kind === ACTION_KIND.merge);
  const byDay = new Map();
  for (const row of merges) {
    const day = new Date(row.at).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
  }
  const mergesPerDay = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, count]) => `${day}=${count}`)
    .join(', ') || 'none';

  const rejectIssues = new Set();
  const failedImplementIssues = new Set();
  for (const row of inboxRows) {
    const issue = issueNumber(row.body);
    if (issue == null) continue;
    if (row.kind === INBOX_KIND.implementerFail) failedImplementIssues.add(issue);
    if (row.kind === INBOX_KIND.review && row.body?.verdict === 'reject') rejectIssues.add(issue);
  }

  let firstPass = 0;
  const mergeIssues = [];
  for (const row of merges) {
    const issue = issueNumber(row.body);
    if (issue == null) continue;
    mergeIssues.push({ issue, at: row.at });
    if (!rejectIssues.has(issue) && !failedImplementIssues.has(issue)) firstPass += 1;
  }
  const totalMerges = mergeIssues.length;
  const firstPassRate = totalMerges === 0
    ? 'n/a'
    : `${(firstPass / totalMerges).toFixed(3)} (${firstPass}/${totalMerges})`;

  let tokenSum = 0;
  for (const merge of mergeIssues) {
    let spent = 0;
    for (const row of inboxRows) {
      if (issueNumber(row.body) !== merge.issue) continue;
      if (!USAGE_INBOX_KINDS.has(row.kind)) continue;
      if (row.at > merge.at) continue;
      spent += roleUsageTokens(row.body);
    }
    tokenSum += spent;
  }
  const tokensPerMergedPr = totalMerges === 0 ? 'n/a' : String(Math.round(tokenSum / totalMerges));

  const restartBudgetExhaustions = inboxRows
    .filter((row) => row.kind === INBOX_KIND.restartBudgetExhaustion).length;

  const roundsByReq = new Map();
  for (const row of actionRows) {
    if (row.kind !== ACTION_KIND.acceptRound) continue;
    const req = requirementNumber(row.body);
    const round = row.body?.round;
    if (req == null || typeof round !== 'number') continue;
    roundsByReq.set(req, Math.max(roundsByReq.get(req) ?? 0, round));
  }
  const acceptanceRounds = [...roundsByReq.entries()].sort((a, b) => a[0] - b[0])
    .map(([req, round]) => `#${req}=${round}`)
    .join(', ') || 'none';

  return {
    mergesPerDay,
    firstPassRate,
    tokensPerMergedPr,
    restartBudgetExhaustions,
    acceptanceRounds,
  };
}

export function formatExamCounters(scores) {
  return [
    `merges per day: ${scores.mergesPerDay}`,
    `first-pass rate: ${scores.firstPassRate}`,
    `tokens per merged pull request: ${scores.tokensPerMergedPr}`,
    `restart-budget exhaustions: ${scores.restartBudgetExhaustions}`,
    `acceptance rounds per requirement: ${scores.acceptanceRounds}`,
  ].join('\n');
}

export function loadExamSources(workspace) {
  const inboxRows = loadJournalRows(workspace, INBOX_FILE, 'row');
  const actionRows = loadJournalRows(workspace, ACTIONS_FILE, 'row');
  return { inboxRows, actionRows };
}

export function scoreWorkspace(workspace) {
  return scoreExamCounters(loadExamSources(workspace));
}

const USAGE = 'usage: v2-exam-scorer.mjs --workspace <dir>\n';

export async function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: { workspace: { type: 'string' } },
    }));
  } catch {
    process.stderr.write(USAGE);
    return 2;
  }
  if (!values.workspace) {
    process.stderr.write(USAGE);
    return 2;
  }
  process.stdout.write(`${formatExamCounters(scoreWorkspace(values.workspace))}\n`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}