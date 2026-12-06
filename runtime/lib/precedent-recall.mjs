const MAX_ITEMS = 3;
const MAX_CHARS = 1500;
const HEADER = 'Precedents (advisory; safety rules take precedence):';
const OVERRIDE = /\b(?:overrid|overrul|supersed|ignor|deviat)|instead of/i;

const touches = (scope, paths) => paths.some(path => path === scope || path.startsWith(`${scope}/`));

/** Up to 3 precedents whose path scope covers a touched path or whose topic matches, in input order. */
export function selectRecall(precedents, { touchedPaths = [], topic }) {
  return precedents.filter(item => item.topic === topic || touches(item.pathScope, touchedPaths)).slice(0, MAX_ITEMS);
}

/** Block of `[PREC-<id>]` lines within 1500 characters, plus the IDs it actually includes. Empty string when nothing is recalled. */
export function recallBlock(precedents, query) {
  const lines = [];
  const recalledIds = [];
  let length = HEADER.length + 1;
  for (const item of selectRecall(precedents, query)) {
    const line = `- [PREC-${item.id}] ${item.decision}: ${item.rationale}`;
    if (length + line.length + 1 > MAX_CHARS) break;
    lines.push(line);
    recalledIds.push(item.id);
    length += line.length + 1;
  }
  const block = lines.length ? `${HEADER}\n${lines.join('\n')}\n` : '';
  return { block, recalledIds };
}

/** Recalled IDs cited anywhere in output text, and the subset cited on a line that also signals an override. */
export function adoption(recalledIds, text = '') {
  const lines = text.split('\n');
  const citedIds = [];
  const overriddenIds = [];
  for (const id of recalledIds) {
    const cites = lines.filter(line => line.includes(`PREC-${id}`));
    if (cites.length) citedIds.push(id);
    if (cites.some(line => OVERRIDE.test(line))) overriddenIds.push(id);
  }
  return { recalledIds, citedIds, overriddenIds };
}
