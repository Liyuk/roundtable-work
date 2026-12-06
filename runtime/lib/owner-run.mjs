/**
 * Owner-run convention (shared with host/rt-work.sh `owner_run`): an issue has owner-run items when it carries the
 * `rt:owner` or `rt:hold` label, or its body has an unchecked task-list line tagged `owner-run`
 * (for example `- [ ] Rotate the deploy key (owner-run)`). Such an issue is only partly the loop's work, so its PR
 * must say `Part of #N` and never a closing keyword.
 */
const OWNER_LABELS = ['rt:owner', 'rt:hold'];
const OWNER_RUN_ITEM = /^[ \t]*[-*+][ \t]+\[ \][^\n]*\bowner-run\b/im;

/** Pure: true when the issue (label names or {name} objects, and body text) has owner-run items. */
export const hasOwnerRun = ({ labels = [], body = '' } = {}) => {
  const names = labels.map((label) => (typeof label === 'string' ? label : label.name));
  return names.some((name) => OWNER_LABELS.includes(name)) || OWNER_RUN_ITEM.test(String(body ?? ''));
};
