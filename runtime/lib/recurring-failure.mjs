import { createHash } from 'node:crypto';
import { scanHygiene } from './hygiene.mjs';

// Recurring failure signatures to one self-sourced issue (docs/self-supervision.md T1, docs/idle-sourcing.md).
// Pure apart from the injected tracker client; `at` is epoch seconds, as in state/failure-records.jsonl.
const DAY_S = 86_400;
const COUNT = 3;
const DAYS = 7;
const IN_PLACE = /(^|\/)(polic(y|ies)|prompts?|skills?)\/|(policy|prompt|skill)[^/]*$/;
const fingerprint = (signature) => createHash('sha256').update(`F1:${signature}`).digest('hex').slice(0, 12);
const marker = (fp) => `<!-- rt:fingerprint ${fp} -->`;
const names = (labels = []) => labels.map((label) => (typeof label === 'string' ? label : label.name));
const line = (r) => `- ${new Date(r.at * 1000).toISOString()} ${r.source}${r.issue ? ` #${r.issue}` : ''}`;

/** Pure: signatures with COUNT or more occurrences in the last DAYS days, as { signature, occurrences }. */
export function recurringFailures(records, now) {
  const groups = new Map();
  for (const r of records) {
    if (now - r.at > DAYS * DAY_S) continue;
    groups.set(r.signature, [...(groups.get(r.signature) ?? []), r]);
  }
  return [...groups].filter(([, rs]) => rs.length >= COUNT).map(([signature, occurrences]) => ({ signature, occurrences }));
}

/** Pure: the one proposal for a recurring signature. The Bench line names the repeat-failure metric I3. */
export function failureProposal({ signature, occurrences }) {
  const fp = fingerprint(signature);
  return {
    fingerprint: fp,
    title: `Recurring failure: ${signature}`,
    body: [
      '## Goal',
      `Remove the recurring failure \`${signature}\` with a structural check.`,
      '',
      '## Evidence',
      ...occurrences.map(line),
      '',
      '## Acceptance',
      '- The delivery is a pull request with a structural fix: a test, type or lint check that fails on the evidence above and passes with the fix.',
      '- Do not edit policy.md, a prompt or a skill file in place; such a change goes through its own reviewed PR.',
      '- `npm test && npm run check` exits 0.',
      '',
      `Fingerprint: ${fp}`,
      'Bench: I3 0/7 -> >=20% (level 0 -> 1) within 7 d',
      '',
      marker(fp),
    ].join('\n'),
    evidence: occurrences.map(line),
  };
}

/**
 * Pure: the paths of a proposed fix that edit a policy, prompt or skill file in place. Empty means PR-shaped.
 * Case-insensitive and conservative: any basename containing policy, prompt or skill, and any prompt(s) or skill(s) directory, is refused, so runtime/lib/prompts.mjs is refused too.
 */
export function inPlacePaths(paths) {
  return paths.filter((path) => IN_PLACE.test(path.toLowerCase()));
}

/**
 * Files or updates one issue per recurring signature. An open issue with the fingerprint gets the new evidence as a comment;
 * a new issue is subject to the daily and open caps from goals.selfReview, the outlet guard on its fix paths and the hygiene scan.
 */
export async function fileRecurringFailures({ client, now, records, goals, filedToday, fixes = {}, hygiene }) {
  const { maxPerDay, maxOpen } = goals.selfReview;
  const open = (await client.listOpen()).map((issue) => ({ ...issue, labels: names(issue.labels), body: issue.body ?? '' }));
  let openSelf = open.filter((issue) => issue.labels.includes('rt:self') || issue.labels.includes('source:self')).length;
  let filed = filedToday;
  const results = [];
  for (const group of recurringFailures(records, now)) {
    const proposal = failureProposal(group);
    const existing = open.find((issue) => issue.body.includes(marker(proposal.fingerprint)));
    const recurred = ['Recurred:', ...proposal.evidence].join('\n');
    if (existing) {
      if ((await scanHygiene({ entries: [{ value: recurred }], ...hygiene })).length) {
        results.push({ fingerprint: proposal.fingerprint, outcome: 'refused', reason: 'hygiene' });
      } else {
        await client.createComment(existing.number, recurred);
        results.push({ fingerprint: proposal.fingerprint, outcome: 'updated', number: existing.number });
      }
    } else if (inPlacePaths(fixes[group.signature] ?? []).length) {
      results.push({ fingerprint: proposal.fingerprint, outcome: 'refused', reason: 'outlet' });
    } else if ((await scanHygiene({ entries: [{ value: proposal.title }, { value: proposal.body }], ...hygiene })).length) {
      results.push({ fingerprint: proposal.fingerprint, outcome: 'refused', reason: 'hygiene' });
    } else if (filed >= maxPerDay || openSelf >= maxOpen) {
      results.push({ fingerprint: proposal.fingerprint, outcome: 'deferred', reason: filed >= maxPerDay ? 'daily-cap' : 'open-cap' });
    } else {
      await client.createLabel('rt:self');
      await client.createLabel('source:self');
      const { number } = await client.createIssue(proposal.title, proposal.body);
      for (const label of ['rt:self', 'source:self', 'type:bug', 'priority:p2']) await client.addLabel(number, label);
      results.push({ fingerprint: proposal.fingerprint, outcome: 'filed', number });
      filed++;
      openSelf++;
    }
  }
  return results;
}
