/** Rare owner questions. One comment, four lines, default on timeout. */
import type { LaneForge } from './lanes.ts';
import { DEFAULT_ASK_TIMEOUT } from './project-config.ts';
import {
  applySessionResolutions,
  openSupervisorSession,
  type SupervisorSession,
} from './supervisor-session.ts';

export type Ask = {
  question: string;
  options: string[];
  defaultOption: string;
  timeout: string;
};

export type PostAskOptions = {
  session?: SupervisorSession;
  home?: string;
  slug?: string;
  laneId?: string;
  title?: string;
  mirrorLabels?: boolean;
  now?: () => number;
};

export type SettleAsksOptions = {
  session?: SupervisorSession;
  home?: string;
  slug?: string;
  mirrorLabels?: boolean;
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

function resolveSession(
  options: { session?: SupervisorSession; home?: string; now?: () => number } | undefined,
): SupervisorSession | undefined {
  if (options?.session) return options.session;
  if (options?.home) return openSupervisorSession(options.home, { now: options.now });
  return undefined;
}

export async function postAsk(
  forge: LaneForge,
  issue: number,
  ask: Ask,
  options?: PostAskOptions,
): Promise<void> {
  const session = resolveSession(options);
  session?.enqueue({
    kind: 'ask',
    issue,
    slug: options?.slug,
    laneId: options?.laneId,
    title: options?.title,
    ask,
    createdAt: options?.now ? new Date(options.now()).toISOString() : undefined,
  });
  if (options?.mirrorLabels !== false) {
    await forge.comment(issue, formatAsk(ask));
    await forge.addLabels(issue, ['rt:ask']);
  }
}

export async function settleAsks(
  forge: LaneForge,
  now: number,
  options?: SettleAsksOptions,
): Promise<number> {
  let settled = 0;
  const session = resolveSession({ ...options, now: () => now });
  const mirrorLabels = options?.mirrorLabels ?? true;

  if (session) {
    const resolvedAsks = session.list({
      kind: 'ask',
      status: 'resolved',
      unappliedOnly: true,
      slug: options?.slug,
    });
    if (resolvedAsks.length) {
      if (mirrorLabels) {
        const issues = await forge.listIssues();
        for (const entry of resolvedAsks) {
          const issue = issues.find((row) => row.number === entry.issue);
          if (issue && issue.state === 'open' && entry.resolution) {
            await forge.comment(entry.issue, `Resolved: ${entry.resolution.by}\n${entry.resolution.reply}`);
          }
        }
      }
      const outcome = await applySessionResolutions({
        session,
        forge,
        slug: options?.slug,
        mirrorLabels,
        now,
      });
      settled += outcome.resumed.length + outcome.blocked.length;
    }

    for (const entry of session.list({ kind: 'ask', status: 'pending', slug: options?.slug })) {
      if (!entry.ask) continue;
      const due = Date.parse(entry.createdAt) + timeoutMs(entry.ask.timeout);
      if (!Number.isFinite(due) || due > now) continue;
      const action = entry.ask.defaultOption === 'block' ? 'block' : 'resume';
      session.reply(entry.id, {
        reply: entry.ask.defaultOption,
        by: 'timeout',
        action,
        resolvedAt: new Date(now).toISOString(),
      });
      if (mirrorLabels) {
        await forge.comment(entry.issue, `Resolved: default\n${entry.ask.defaultOption}`);
      }
      await applySessionResolutions({ session, forge, slug: options?.slug, mirrorLabels, now });
      settled += 1;
    }
  }

  for (const issue of await forge.listIssues()) {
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
      const pending = session?.list({ kind: 'ask', status: 'pending', issue: issue.number, slug: options?.slug })[0];
      if (pending && session) {
        session.reply(pending.id, {
          reply: later[later.length - 1].body,
          by: 'github',
          action: 'resume',
          resolvedAt: new Date(now).toISOString(),
        });
        session.markApplied(pending.id, new Date(now).toISOString());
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
    const pending = session?.list({ kind: 'ask', status: 'pending', issue: issue.number, slug: options?.slug })[0];
    if (pending && session) {
      session.reply(pending.id, {
        reply: ask.defaultOption,
        by: 'timeout',
        action: ask.defaultOption === 'block' ? 'block' : 'resume',
        resolvedAt: new Date(now).toISOString(),
      });
      session.markApplied(pending.id, new Date(now).toISOString());
    }
    settled += 1;
  }
  return settled;
}
