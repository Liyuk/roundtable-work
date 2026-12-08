/** Rare owner questions. One comment, four lines, default on timeout. */
import { openInbox, type InboxHandle } from './inbox.ts';
import type { LaneForge } from './lanes.ts';
import { DEFAULT_ASK_TIMEOUT } from './project-config.ts';

export type LaneAskInput = {
  id?: string;
  issue: number;
  laneId?: string;
  title?: string;
  slug?: string;
  question: string;
  options: string[];
  defaultOption: string;
  timeout: string;
  createdAt?: string;
  mirrorGitHub?: boolean;
};

export type LaneBlockInput = {
  id?: string;
  issue: number;
  laneId?: string;
  title?: string;
  slug?: string;
  stage?: string;
  reason: string;
  createdAt?: string;
  mirrorGitHub?: boolean;
};

function uniqueInterventionId(inbox: Pick<InboxHandle, 'row'>, prefix: string, issue: number): string {
  const now = Date.now();
  let id = `${prefix}:${issue}:${now}`;
  let seq = 1;
  while (inbox.row(id)) {
    seq += 1;
    id = `${prefix}:${issue}:${now}:${seq}`;
  }
  return id;
}

export function enqueueLaneAsk(inbox: InboxHandle, input: LaneAskInput): string | null {
  if (inbox.unresolved('lane_ask').some((row) => row.body.issue === input.issue)) return null;
  const id = input.id ?? uniqueInterventionId(inbox, 'lane_ask', input.issue);
  const appended = inbox.append({
    id,
    kind: 'lane_ask',
    body: {
      issue: input.issue,
      laneId: input.laneId ?? null,
      title: input.title ?? '',
      slug: input.slug ?? null,
      question: input.question,
      options: input.options,
      defaultOption: input.defaultOption,
      timeout: input.timeout,
      createdAt: input.createdAt ?? new Date().toISOString(),
      mirrorGitHub: input.mirrorGitHub ?? true,
    },
  });
  return appended ? id : null;
}

export function enqueueLaneBlock(inbox: InboxHandle, input: LaneBlockInput): string | null {
  if (inbox.unresolved('lane_block').some((row) => row.body.issue === input.issue)) return null;
  const id = input.id ?? uniqueInterventionId(inbox, 'lane_block', input.issue);
  const appended = inbox.append({
    id,
    kind: 'lane_block',
    body: {
      issue: input.issue,
      laneId: input.laneId ?? null,
      title: input.title ?? '',
      slug: input.slug ?? null,
      stage: input.stage ?? 'blocked',
      reason: input.reason,
      createdAt: input.createdAt ?? new Date().toISOString(),
      mirrorGitHub: input.mirrorGitHub ?? true,
    },
  });
  return appended ? id : null;
}

export function hasUnresolvedIntervention(inbox: Pick<InboxHandle, 'unresolved'>, issue: number): boolean {
  return inbox.unresolved().some((row) => row.body.issue === issue);
}

export type Ask = {
  question: string;
  options: string[];
  defaultOption: string;
  timeout: string;
};

export type PostAskOptions = {
  inbox?: InboxHandle;
  home?: string;
  laneId?: string;
  title?: string;
  slug?: string;
  now?: () => number;
  mirrorGitHub?: boolean;
};

export type SettleAsksOptions = {
  inbox?: InboxHandle;
  home?: string;
  mirrorGitHub?: boolean;
};

export function formatAsk(ask: Ask): string {
  const options = ask.options.length ? ask.options.join(' | ') : ask.defaultOption;
  return [
    `Question: ${ask.question}`,
    `Options: ${options}`,
    `Default: ${ask.defaultOption}`,
    `Timeout: ${ask.timeout || DEFAULT_ASK_TIMEOUT}`,
  ].join('\n');
}

export function parseAsk(body: string): Ask | null {
  const question = body.match(/^Question:\s*(.+)$/m)?.[1]?.trim();
  const options = body.match(/^Options:\s*(.+)$/m)?.[1]?.split('|').map((part) => part.trim()).filter(Boolean) ?? [];
  const defaultOption = body.match(/^Default:\s*(.+)$/m)?.[1]?.trim();
  const timeout = body.match(/^Timeout:\s*(.+)$/m)?.[1]?.trim();
  if (!question || !defaultOption || !timeout) return null;
  return { question, options, defaultOption, timeout };
}

export function timeoutMs(text: string): number {
  const match = text.trim().match(/^(\d+)\s*(h|m|s)$/i);
  if (!match) return 24 * 60 * 60 * 1000;
  const n = Number(match[1]);
  if (match[2].toLowerCase() === 'h') return n * 60 * 60 * 1000;
  if (match[2].toLowerCase() === 'm') return n * 60 * 1000;
  return n * 1000;
}

export async function postAsk(
  forge: LaneForge,
  issue: number,
  ask: Ask,
  options: PostAskOptions = {},
): Promise<string | null> {
  const mirrorGitHub = options.mirrorGitHub ?? true;
  const inbox = options.inbox ?? (options.home ? openInbox(options.home) : undefined);
  let itemId: string | null = null;
  if (inbox) {
    const now = options.now?.() ?? Date.now();
    itemId = enqueueLaneAsk(inbox, {
      issue,
      laneId: options.laneId,
      title: options.title,
      slug: options.slug,
      question: ask.question,
      options: ask.options,
      defaultOption: ask.defaultOption,
      timeout: ask.timeout || DEFAULT_ASK_TIMEOUT,
      createdAt: new Date(now).toISOString(),
      mirrorGitHub,
    });
  }
  if (mirrorGitHub) {
    await forge.comment(issue, formatAsk(ask));
    await forge.addLabels(issue, ['rt:ask']);
  }
  return itemId;
}

export async function settleAsks(
  forge: LaneForge,
  now: number,
  options: SettleAsksOptions = {},
): Promise<number> {
  const inbox = options.inbox ?? (options.home ? openInbox(options.home) : undefined);
  let settled = 0;
  const issues = await forge.listIssues();
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));

  for (const issue of issues) {
    if (issue.state !== 'open' || !issue.labels.includes('rt:ask')) continue;
    const comments = await forge.listComments(issue.number);
    const askIndex = comments.findIndex((comment) => parseAsk(comment.body));
    if (askIndex < 0) continue;
    const askComment = comments[askIndex];
    const ask = parseAsk(askComment.body);
    if (!ask) continue;
    const later = comments.slice(askIndex + 1).filter((comment) => !comment.body.startsWith('Question:') && !comment.body.startsWith('Resolved:') && !comment.body.startsWith('<!-- rt:'));
    if (later.length) {
      await forge.removeLabels(issue.number, ['rt:ask']);
      if (inbox) {
        const reply = later[0].body.trim();
        for (const row of inbox.unresolved('lane_ask').filter((r) => r.body.issue === issue.number)) {
          inbox.resolve(row.id, { action: 'answer', reply, resolvedBy: 'owner' });
          inbox.markResumed(row.id);
        }
      }
      settled += 1;
      continue;
    }
    const due = Date.parse(askComment.createdAt) + timeoutMs(ask.timeout);
    if (!Number.isFinite(due) || due > now) continue;
    await forge.comment(issue.number, `Resolved: default\n${ask.defaultOption}`);
    await forge.removeLabels(issue.number, ['rt:ask']);
    if (ask.defaultOption === 'block') {
      await forge.addLabels(issue.number, ['rt:blocked']);
      await forge.removeLabels(issue.number, ['rt:go']);
    }
    if (inbox) {
      for (const row of inbox.unresolved('lane_ask').filter((r) => r.body.issue === issue.number)) {
        inbox.resolve(row.id, {
          action: ask.defaultOption === 'block' ? 'block' : 'timeout_default',
          reply: ask.defaultOption,
          resolvedBy: 'timeout',
        });
        inbox.markResumed(row.id);
      }
    }
    settled += 1;
  }

  if (inbox) {
    for (const row of inbox.unresolved('lane_ask')) {
      const issueNum = Number(row.body.issue);
      const createdAt = typeof row.body.createdAt === 'string' ? row.body.createdAt : '';
      const timeout = typeof row.body.timeout === 'string' ? row.body.timeout : DEFAULT_ASK_TIMEOUT;
      const defaultOption = typeof row.body.defaultOption === 'string' ? row.body.defaultOption : 'block';
      const due = Date.parse(createdAt) + timeoutMs(timeout);
      if (!Number.isFinite(due) || due > now) continue;

      const action = defaultOption === 'block' ? 'block' : 'timeout_default';
      inbox.resolve(row.id, { action, reply: defaultOption, resolvedBy: 'timeout' });

      const mirror = row.body.mirrorGitHub !== false && (options.mirrorGitHub ?? true);
      const issue = byNumber.get(issueNum);
      if (mirror && issue && issue.state === 'open') {
        await forge.comment(issueNum, `Resolved: default\n${defaultOption}`);
        if (issue.labels.includes('rt:ask')) await forge.removeLabels(issueNum, ['rt:ask']);
        if (defaultOption === 'block') {
          if (!issue.labels.includes('rt:blocked')) await forge.addLabels(issueNum, ['rt:blocked']);
          if (issue.labels.includes('rt:go')) await forge.removeLabels(issueNum, ['rt:go']);
        }
        inbox.markResumed(row.id);
      } else if (defaultOption === 'block') {
        inbox.markResumed(row.id);
      }
      settled += 1;
    }
  }

  return settled;
}
