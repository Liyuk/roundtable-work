/** Secret redaction shared by lane prompts, notes, and logs. */

const SECRET = [
  /\bgithub_pat_[A-Za-z0-9_]+/g,
  /\bgh[pousr]_[A-Za-z0-9_]+/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+\S+/gi,
  /\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*["']?\S+/gi,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET) out = out.replace(pattern, '[redacted]');
  return out;
}

export function clipRedacted(text: string, max = 2000): string {
  const clean = redactSecrets(text).replace(/\r/g, '').trim();
  if (clean.length <= max) return clean;
  return clean.slice(-max);
}

export function oneLine(text: string, max = 240): string {
  return clipRedacted(text, max).replace(/\s+/g, ' ').trim();
}

export function diffHasSecret(diff: string): boolean {
  const added = diff
    .split('\n')
    .filter((line) => line.startsWith('+') && !/^\+\+\+(?:$|\s)/.test(line))
    .map((line) => line.slice(1))
    .join('\n');
  return redactSecrets(added) !== added;
}

/** Drop hunks whose path matches a configured sensitive path. Always redact secrets. */
export function redactDiff(diff: string, sensitivePaths: readonly string[]): string {
  const blocks = diff.split(/(?=^diff --git )/m);
  const kept = blocks.map((block) => {
    const header = block.split('\n')[0] ?? '';
    const path = header.match(/ b\/(\S+)/)?.[1] ?? '';
    if (path && sensitivePaths.some((needle) => needle && (path === needle || path.startsWith(needle.replace(/\/$/, '') + '/')))) {
      return `diff --git a/${path} b/${path}\n[redacted sensitive path]\n`;
    }
    return redactSecrets(block);
  });
  return kept.join('');
}
